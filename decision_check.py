"""The exact Future AGI Code evaluator, followed by a local replay harness."""


def evaluate(input, output, expected, context, **kwargs):
    labels = ("Draft", "Wait", "Review", "Settled")
    if expected not in labels or output not in labels:
        return {"score": 0.0, "reason": "Missing or invalid invoice decision"}
    if output != expected:
        return {"score": 0.0, "reason": "Expected %s, got %s" % (expected, output)}
    return {"score": 1.0, "reason": "Exact decision match: %s" % output}


def replay():
    import csv
    import hashlib
    from pathlib import Path

    source = Path(__file__).parent / "docs" / "synthetic-cases.csv"
    normalized = source.read_bytes().replace(b"\r\n", b"\n")
    if hashlib.sha256(normalized).hexdigest() != "cf3a6e8bdb2dbc3304fa9ac57d3cc135ec41f1184d715393bfbb96b34274a753":
        raise ValueError("The file differs from the 14 cases used in the hosted run.")
    rows = list(csv.DictReader(normalized.decode("utf-8").splitlines()))
    if len(rows) != 14 or len({r["input"] for r in rows}) != 14:
        raise ValueError("Expected 14 distinct scenarios.")
    rejected = 0
    for row in rows:
        name, actual, target = row["input"], row["response"], row["expected"]
        result = evaluate(name, actual, target, {})
        print(f"{name:20} {result['reason']}")
        if result["score"] != 1.0:
            raise ValueError(f"Decision mismatch in {name}")
        # Local controls only. They never enter the hosted dataset.
        for altered in ("Draft", "Review", "Settled", "Wait", "", None, "unknown"):
            if altered == target:
                continue
            if evaluate(name, altered, target, {})["score"] != 0.0:
                raise ValueError(f"False pass for {name} with {altered!r}")
            rejected += 1
    print(f"Local replay: {len(rows)} matches. {rejected} altered outputs rejected.")


if __name__ == "__main__":
    replay()
