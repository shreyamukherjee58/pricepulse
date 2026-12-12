"""
PRICE PULSE - backend (pure Python standard library, no installs)
Run locally:  python backend.py        -> http://localhost:8000
Replit:       paste, Run, copy the URL into API_BASE in app.js
ALL DATA IS SYNTHETIC (fictional GreenLeaf Organics and fictional competitors).
"""
import csv
import io
import json
import math
import os
import re
import statistics
import time
from dataclasses import dataclass, replace
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ---------------- Owner settings ----------------
MIN_MARGIN = 0.25                 # floor: price >= cost / (1 - 0.25)
THIN_MARGIN = 0.30                # gross margin below this = "thin"
MAX_MOVE = 0.15                   # max change in one recommendation step
STALE_DAYS = 14                   # older competitor data is excluded
AUTO_MATCH = 0.90                 # PDF section 5 thresholds
REVIEW_MATCH = 0.70
ELASTICITY_RANGE = (-0.8, -1.5)   # ASSUMPTION, never shown as measured
MAX_PRODUCTS = 150                # Pro plan limit (PDF section 10)
TODAY = date.today()

# ---------------- Synthetic data ----------------
SAMPLE_CSV = """sku,name,size,unit,cost,price,units_prev,units_now
GL-001,Organic Aloe Gel 200 ml,200,ml,150,299,120,70
GL-002,Organic Granola Honey Oats 400 g,400,g,180,219,200,260
GL-003,Organic Coconut Oil 500 ml,500,ml,210,330,90,88
GL-004,Organic Turmeric Face Wash 100 ml,100,ml,60,189,40,45
"""

# (store, title, listed price, days ago, source). All synthetic.
SYNTHETIC_LISTINGS = {
    "GL-001": [
        ("StoreA", "Organic Aloe Vera Gel 200 ml", 249, 3, "Owner-entered"),
        ("StoreB", "Organic Aloe Gel 100 ml", 139, 5, "Synthetic"),
        ("StoreC", "Organic Aloe Gel 500 ml", 549, 2, "Synthetic"),
        ("StoreD", "Organic Aloe Gel 200 ml", 269, 4, "Synthetic"),
        ("StoreE", "Aloe Vera Gel 200 ml", 199, 1, "Synthetic"),          # not organic
        ("StoreF", "Organic Aloe Vera Juice 1 l", 180, 1, "Synthetic"),   # different product
    ],
    "GL-002": [
        ("StoreA", "Organic Granola Honey Oats 400 g", 269, 3, "Owner-entered"),
        ("StoreB", "Organic Granola Honey Oats 500 g", 339, 6, "Synthetic"),
        ("StoreC", "Organic Granola Honey Oats 350 g", 229, 2, "Synthetic"),
        ("StoreD", "Granola Honey Oats 400 g", 245, 2, "Synthetic"),      # not organic
    ],
    "GL-003": [
        ("StoreA", "Organic Coconut Oil 500 ml", 320, 3, "Synthetic"),
        ("StoreB", "Organic Coconut Oil 1 l", 610, 4, "Synthetic"),
        ("StoreC", "Organic Coconut Oil 250 ml", 150, 2, "Synthetic"),
    ],
    "GL-004": [
        ("StoreA", "Organic Turmeric Face Wash 100 ml", 175, 40, "Synthetic"),  # stale
    ],
}

# ---------------- Models and loading ----------------
@dataclass
class Product:
    sku: str
    name: str
    size: float        # pack size in base unit (g or ml)
    unit: str          # "g" or "ml"
    cost: float
    price: float
    units_prev: int    # units sold in the 90 days before
    units_now: int     # units sold in the last 90 days


STATE = {"catalogue": [], "decisions": []}


def load_catalogue(text):
    reader = csv.DictReader(io.StringIO(text))
    required = {"sku", "name", "size", "unit", "cost", "price", "units_prev", "units_now"}
    if not reader.fieldnames or not required.issubset({h.strip() for h in reader.fieldnames}):
        raise ValueError("CSV needs columns: " + ", ".join(sorted(required)))
    products = []
    for i, raw in enumerate(reader, start=2):
        row = {k.strip(): (v or "").strip() for k, v in raw.items() if k}
        try:
            p = Product(sku=row["sku"], name=row["name"], size=float(row["size"]),
                        unit=row["unit"].lower(), cost=float(row["cost"]),
                        price=float(row["price"]), units_prev=int(row["units_prev"]),
                        units_now=int(row["units_now"]))
        except (KeyError, ValueError) as e:
            raise ValueError(f"Row {i}: bad value ({e})")
        if p.cost <= 0 or p.price <= 0 or p.size <= 0 or p.unit not in ("g", "ml"):
            raise ValueError(f"Row {i}: cost, price and size must be > 0; unit must be g or ml")
        products.append(p)
    if not products:
        raise ValueError("No products found in CSV")
    if len(products) > MAX_PRODUCTS:
        raise ValueError(f"Pro plan limit is {MAX_PRODUCTS} products")
    return products


def listings_for(sku):
    return [{"store": s, "title": t, "price": pr,
             "observed": TODAY - timedelta(days=d), "source": src}
            for (s, t, pr, d, src) in SYNTHETIC_LISTINGS.get(sku, [])]


# ---------------- Normalisation and matching ----------------
UNIT_MAP = {"g": ("g", 1), "kg": ("g", 1000), "ml": ("ml", 1), "l": ("ml", 1000)}
SIZE_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\b")
STOP = {"the", "and", "with", "of", "a", "by", "pure", "vera"}
QUALITY = {"organic", "honey", "vanilla", "chocolate", "unsweetened"}


def parse_size(title):
    m = SIZE_RE.search(title.lower())
    if not m:
        return None
    qty, unit = float(m.group(1)), m.group(2)
    base, mult = UNIT_MAP[unit]
    return qty * mult, base


def tokens(title):
    t = SIZE_RE.sub(" ", title.lower())
    t = re.sub(r"[^a-z ]", " ", t)
    return {w for w in t.split() if w not in STOP}


def match_score(ours, theirs):
    a, b = tokens(ours), tokens(theirs)
    if (a & QUALITY) != (b & QUALITY):
        return 0.0, "variant differs (e.g. organic vs not)"
    if not (a and b):
        return 0.0, "no name tokens"
    return len(a & b) / len(a | b), "name overlap"


def market_position(p, listings):
    rows, valid = [], []
    for l in listings:
        parsed = parse_size(l["title"])
        same_unit = parsed is not None and parsed[1] == p.unit
        if same_unit:
            score, why = match_score(p.name, l["title"])
            equiv = round(l["price"] / parsed[0] * p.size, 2)   # unit-price normalisation
        else:
            score, why, equiv = 0.0, "pack unit differs or missing", None
        status = "auto" if score >= AUTO_MATCH else "review" if score >= REVIEW_MATCH else "reject"
        age = (TODAY - l["observed"]).days
        fresh = age <= STALE_DAYS
        if status == "auto" and fresh and equiv is not None:
            valid.append(equiv)
        rows.append({
            "store": l["store"], "title": l["title"], "listed": l["price"],
            "score": round(score * 100), "status": status, "why": why,
            "equiv": equiv, "age": age, "fresh": fresh,
            "observed": l["observed"].isoformat(), "source": l["source"],
        })
    out = {"rows": rows, "n_valid": len(valid), "low": None, "median": None, "high": None}
    if valid:
        out.update(low=round(min(valid), 2),
                   median=round(statistics.median(valid), 2),
                   high=round(max(valid), 2))
    return out


# ---------------- Pricing rules and guardrail ----------------
def gross_margin(price, cost):
    return (price - cost) / price * 100


def floor_price(cost):
    return cost / (1 - MIN_MARGIN)


def x9_down(cap):
    """Largest price ending in 9 that is <= cap. E.g. 251.85 -> 249."""
    return ((math.floor(cap) - 9) // 10) * 10 + 9


def guard(price, cost):
    """Server-side rule: never below the floor."""
    return round(max(price, math.ceil(floor_price(cost) * 100) / 100), 2)


def recommend(p, mkt):
    floor = floor_price(p.cost)
    trend = (p.units_now - p.units_prev) / p.units_prev if p.units_prev else 0.0
    n = mkt["n_valid"]
    action, target, reasons = "hold", p.price, []
    margin = gross_margin(p.price, p.cost)

    if p.price < floor:
        action, target = "raise", floor
        reasons.append(f"Current price {p.price:.0f} is below your {MIN_MARGIN:.0%} margin floor of {floor:.0f}.")
        if n > 0 and p.price < mkt["median"] and trend > 0.10 and margin < THIN_MARGIN * 100:
            mkt_target = x9_down(min(mkt["median"], p.price * (1 + MAX_MOVE)))
            if mkt_target > target:
                target = mkt_target
                reasons.append(f"Below market median ({mkt['median']:.0f}), sales up {trend:.0%}, "
                               f"margin only {margin:.1f}%.")
    elif n == 0:
        reasons.append("No fresh, verified competitor data, so market position is unknown. Hold.")
    elif p.price > mkt["high"]:
        if trend < -0.10:
            action = "lower"
            target = max(x9_down(max(mkt["median"], floor)), round(p.price * (1 - MAX_MOVE), 2))
            reasons.append(f"Above the highest verified competitor ({mkt['high']:.0f}) "
                           f"and sales down {abs(trend):.0%}.")
        else:
            reasons.append("Above market, but sales are holding. This may be premium positioning; "
                           "do not cut on price alone.")
    elif p.price < mkt["median"]:
        margin = gross_margin(p.price, p.cost)
        if trend > 0.10 and margin < THIN_MARGIN * 100:
            action = "raise"
            target = x9_down(min(mkt["median"], p.price * (1 + MAX_MOVE)))
            reasons.append(f"Below market median ({mkt['median']:.0f}), sales up {trend:.0%}, "
                           f"margin only {margin:.1f}%.")
        elif trend < -0.10:
            reasons.append("Below market and sales falling. Likely a demand or quality issue, not only price.")
        else:
            reasons.append("Below market median, but no strong signal to change.")
    else:
        reasons.append("Within the market range. Hold.")

    if action != "hold":
        target = guard(target, p.cost)
        if (action == "raise" and target <= p.price) or (action == "lower" and target >= p.price):
            action, target = "hold", p.price
            reasons.append("The market limit is at or below your current price, so no change is suggested.")

    if action == "hold":
        target = p.price

    return {
        "sku": p.sku, "name": p.name, "action": action,
        "old_price": p.price, "new_price": round(target, 2),
        "floor": round(floor, 2),
        "margin_old": round(gross_margin(p.price, p.cost), 2),
        "margin_new": round(gross_margin(target, p.cost), 2),
        "gp_unit_old": round(p.price - p.cost, 2),
        "gp_unit_new": round(target - p.cost, 2),
        "reasons": reasons, "n_valid": n, "median": mkt["median"],
        "note": "Gross margin = (price - cost) / price. Fees, shipping, tax and returns are not included.",
    }


# ---------------- What-if simulator ----------------
def scenario_range(p, new_price):
    gp_old = (p.price - p.cost) * p.units_now
    rev_old = p.price * p.units_now
    revs, gps = [], []
    for e in ELASTICITY_RANGE:                       # ASSUMPTION: constant elasticity
        units = p.units_now * (new_price / p.price) ** e
        revs.append(new_price * units)
        gps.append((new_price - p.cost) * units)
    breakeven = None
    if new_price > p.cost and p.units_now:
        breakeven = (gp_old / (new_price - p.cost)) / p.units_now - 1
    return {"new_price": new_price, "rev_old": rev_old, "gp_old": gp_old,
            "rev_low": min(revs), "rev_high": max(revs),
            "gp_low": min(gps), "gp_high": max(gps),
            "breakeven_change": breakeven}


# ---------------- Tests (PDF formulas and guardrail) ----------------
def run_tests():
    results = []

    def check(name, ok):
        results.append((name, bool(ok)))

    sample = {p.sku: p for p in load_catalogue(SAMPLE_CSV)}
    aloe, gran = sample["GL-001"], sample["GL-002"]

    check("margin 299 on cost 150 = 49.83%", round(gross_margin(299, 150), 2) == 49.83)
    check("floor for cost 150 = 200", floor_price(150) == 200)
    check("aloe at 259 = 42.08%", round(gross_margin(259, 150), 2) == 42.08)
    check("granola at 249 = 27.71%", round(gross_margin(249, 180), 2) == 27.71)
    check("unit price 299 per 200 ml -> per 100 ml = 149.5", round(299 / 200 * 100, 2) == 149.5)
    check("x9 rounding 251.85 -> 249", x9_down(251.85) == 249)
    check("organic vs non-organic = no match",
          match_score("Organic Aloe Gel 200 ml", "Aloe Vera Gel 200 ml")[0] == 0)
    check("wash vs scrub = below review threshold",
          match_score("Organic Turmeric Face Wash 100 ml",
                      "Organic Turmeric Face Scrub 100 ml")[0] < REVIEW_MATCH)

    r = recommend(aloe, market_position(aloe, listings_for("GL-001")))
    check("aloe -> LOWER to 259", r["action"] == "lower" and r["new_price"] == 259)
    check("aloe profit per unit 149 -> 109", r["gp_unit_new"] == 109)

    r = recommend(gran, market_position(gran, listings_for("GL-002")))
    check("granola -> RAISE to 249", r["action"] == "raise" and r["new_price"] == 249)
    check("granola margin 27.71 after change", r["margin_new"] == 27.71)

    stale = market_position(sample["GL-004"], listings_for("GL-004"))
    check("stale turmeric data excluded", stale["n_valid"] == 0)

    hard = Product("T-1", "Test", 100, "ml", 200, 300, 100, 50)
    r = recommend(hard, {"n_valid": 3, "median": 240, "low": 230, "high": 250})
    check("guardrail: never below floor (high cost)", r["new_price"] >= floor_price(200))

    below = Product("T-2", "Test", 100, "ml", 150, 190, 100, 100)
    r = recommend(below, {"n_valid": 3, "median": 240, "low": 230, "high": 250})
    check("below-floor item raised to floor", r["action"] == "raise" and r["new_price"] >= 200)

    for name, ok in results:
        print(("PASS " if ok else "FAIL ") + name)
    passed = sum(ok for _, ok in results)
    print(f"{passed}/{len(results)} checks passed\n")


# ---------------- State and actions ----------------
def find(sku):
    for p in STATE["catalogue"]:
        if p.sku == sku:
            return p
    raise ValueError(f"unknown sku {sku}")


def build_state():
    products, ok = [], 0
    for p in STATE["catalogue"]:
        mkt = market_position(p, listings_for(p.sku))
        rec = recommend(p, mkt)
        if rec["new_price"] >= floor_price(p.cost) - 1e-9:
            ok += 1
        trend = (p.units_now - p.units_prev) / p.units_prev * 100 if p.units_prev else 0.0
        products.append({
            "sku": p.sku, "name": p.name, "size": p.size, "unit": p.unit,
            "cost": p.cost, "price": p.price,
            "units_prev": p.units_prev, "units_now": p.units_now,
            "trend_pct": round(trend, 1),
            "margin": round(gross_margin(p.price, p.cost), 2),
            "floor": round(floor_price(p.cost), 2),
            "market": mkt, "rec": rec,
            "scenario": scenario_range(p, rec["new_price"]) if rec["action"] != "hold" else None,
        })
    actions = [x["rec"]["action"] for x in products]
    return {
        "as_of": TODAY.isoformat(),
        "elasticity_range": list(ELASTICITY_RANGE),
        "rules": {
            "min_margin": round(MIN_MARGIN * 100, 1),
            "thin_margin": round(THIN_MARGIN * 100, 1),
            "stale_days": STALE_DAYS,
            "max_products": MAX_PRODUCTS,
        },
        "products": products,
        "decisions": STATE["decisions"],
        "summary": {"total": len(products), "floor_ok": ok,
                    "raise": actions.count("raise"), "lower": actions.count("lower"),
                    "hold": actions.count("hold")},
    }


def set_catalogue(body):
    products = load_catalogue(str(body.get("csv", "")))
    STATE["catalogue"] = products
    STATE["decisions"] = []
    return {"ok": True, "count": len(products)}


def whatif(body):
    p = find(str(body["sku"]))
    change = float(body["change_pct"])
    new_price = round(p.price * (1 + change / 100), 2)
    if new_price <= p.cost:
        raise ValueError("new price would be at or below cost")
    floor = floor_price(p.cost)
    s = scenario_range(p, new_price)
    s.update(old_price=p.price, change_pct=change, floor=round(floor, 2),
             below_floor=new_price < floor - 1e-9)
    return s


def add_decision(body):
    p = find(str(body["sku"]))
    proposed = round(float(body["proposed"]), 2)
    accepted = bool(body["accepted"])
    floor = floor_price(p.cost)
    if accepted and proposed < floor - 1e-9:
        raise ValueError(f"guardrail: {proposed} is below your floor of {floor:.2f}")
    if accepted:
        STATE["catalogue"][STATE["catalogue"].index(p)] = replace(p, price=proposed)
    STATE["decisions"].insert(0, {
        "time": time.strftime("%H:%M:%S"), "sku": p.sku, "name": p.name,
        "old_price": p.price, "proposed": proposed, "accepted": accepted,
    })
    return {"ok": True}


def reset(_body):
    STATE["catalogue"] = load_catalogue(SAMPLE_CSV)
    STATE["decisions"] = []
    return {"ok": True}


# ---------------- HTTP server (standard library) ----------------
class Handler(BaseHTTPRequestHandler):

    def serve_static(self, fname):
        types = {
            "html": "text/html; charset=utf-8",
            "css": "text/css; charset=utf-8",
            "js": "application/javascript; charset=utf-8",
        }
        ext = fname.rsplit(".", 1)[-1]
        full = os.path.join(os.path.dirname(os.path.abspath(__file__)), fname)
        try:
            with open(full, "rb") as f:
                data = f.read()
        except FileNotFoundError:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", types.get(ext, "text/plain; charset=utf-8"))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send(self, code, payload=None):
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        return json.loads(raw) if raw.strip() else {}

    def do_OPTIONS(self):
        self._send(204)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/index.html"):
            return self.serve_static("index.html")
        if path == "/style.css":
            return self.serve_static("style.css")
        if path == "/app.js":
            return self.serve_static("app.js")
        try:
            if path == "/api/health":
                return self._send(200, {"ok": True})
            if path == "/api/state":
                return self._send(200, build_state())
            return self._send(404, {"error": "not found"})
        except Exception as e:
            return self._send(500, {"error": str(e)})

    def do_POST(self):
        path = self.path.split("?")[0]
        routes = {"/api/catalogue": set_catalogue, "/api/whatif": whatif,
                  "/api/decision": add_decision, "/api/reset": reset}
        fn = routes.get(path)
        if fn is None:
            return self._send(404, {"error": "not found"})
        try:
            return self._send(200, fn(self._read_json()))
        except (ValueError, KeyError, TypeError) as e:
            return self._send(400, {"error": f"bad request: {e}"})
        except Exception as e:
            return self._send(500, {"error": str(e)})


if __name__ == "__main__":
    run_tests()
    STATE["catalogue"] = load_catalogue(SAMPLE_CSV)
    port = int(os.environ.get("PORT", 8000))   # Replit: change to 8080 if the URL does not open
    print(f"PRICE PULSE backend on port {port} (all data synthetic)")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()