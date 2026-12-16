"""Reusable acceptance cases for bounded, structured knowledge; local only."""
from itertools import chain, combinations
import json
from pathlib import Path


def casebook(path=Path(__file__).with_name("knowledge_cases.json")):
    return json.loads(path.read_text(encoding="utf-8"))


def claim(case):
    return {k: case[k] for k in ("weights", "values", "capacity", "chosen")}


def oracle(case):
    request = claim(case)
    weights, values, cap, chosen = (request[k] for k in ("weights", "values", "capacity", "chosen"))
    if (len(chosen) != len(set(chosen)) or
            any(type(i) is not int or not 0 <= i < len(weights) for i in chosen)):
        return {"status": "malformed"}
    # Explicit enumeration is independent of the submitter's dynamic-programming verifier.
    all_sets = chain.from_iterable(combinations(range(len(weights)), i) for i in range(len(weights)+1))
    optimum = max(sum(values[i] for i in subset) for subset in all_sets
                  if sum(weights[i] for i in subset) <= cap)
    weight, value = sum(weights[i] for i in chosen), sum(values[i] for i in chosen)
    return {"status": "verified" if weight <= cap and value == optimum else "rejected",
            "optimum": optimum, "weight": weight, "value": value}


if __name__ == "__main__":
    cases = casebook()
    outcomes = [(row["case"], oracle(row)) for row in cases]
    if [result for _, result in outcomes] != [row["expected"] for row in cases]:
        raise SystemExit("Independent oracle disagreed with fixture")
    for name, outcome in outcomes:
        print(name, outcome)
