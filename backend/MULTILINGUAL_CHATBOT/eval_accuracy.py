"""
Per-language accuracy baseline for the multilingual chatbot.

For every language it replays that language's own training patterns through the
*real* inference pipeline and reports:

  * self-consistency  - does the SVM predict the intent the pattern came from?
  * generic fallback  - did the request collapse to the "I don't understand" reply?
  * confusions        - the intent pairs that get mixed up most

Usage:
  python backend/MULTILINGUAL_CHATBOT/eval_accuracy.py
  python backend/MULTILINGUAL_CHATBOT/eval_accuracy.py --lang tl,ja
"""

import argparse
import io
import json
import os
import re
import sys
from collections import Counter, defaultdict

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
sys.path.insert(0, SCRIPTS_DIR)

import numpy as np
import chatbot_multilingual as cb

INTENTS_DIR = os.path.join(BASE_DIR, "intents")
MODELS_DIR = os.path.join(BASE_DIR, "models")


def load_patterns(language):
    """Return {tag: [pattern, ...]} for one language."""
    path = os.path.join(INTENTS_DIR, "intents_%s.json" % language)
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    out = defaultdict(list)
    for intent in data["intents"]:
        tag = intent.get("tag")
        for pattern in intent.get("patterns", []):
            if isinstance(pattern, str) and pattern.strip():
                out[tag].append(pattern)
    return dict(out)


def response_owner_index(language):
    """Map each canned response string -> the intent tag it belongs to."""
    path = os.path.join(MODELS_DIR, "intent_responses_%s.json" % language)
    with open(path, encoding="utf-8") as fh:
        responses = json.load(fh)
    index = {}
    for tag, texts in responses.items():
        if not isinstance(texts, list):
            continue
        for text in texts:
            index.setdefault(text, set()).add(tag)
    return index


def evaluate(language, embedder):
    clf, label_encoder, intent_responses = cb.get_models(language)
    if clf is None:
        print("[%s] MODEL FAILED TO LOAD" % language)
        return None

    patterns_by_tag = load_patterns(language)
    owners = response_owner_index(language)
    generic = cb.get_low_confidence_response(language).strip()

    y_true, y_pred = [], []
    e2e_correct = e2e_generic = e2e_other = 0

    for tag, patterns in patterns_by_tag.items():
        for pattern in patterns:
            normalized = cb.normalize_input(pattern, language)

            # --- raw classifier prediction ---------------------------------
            emb = embedder.encode([normalized], convert_to_numpy=True,
                                   show_progress_bar=False)
            proba = clf.predict_proba(emb)[0]
            idx = int(np.argmax(proba))
            y_true.append(tag)
            y_pred.append(label_encoder.inverse_transform([idx])[0])

            # --- full pipeline, as the API would answer it -----------------
            raw = cb.get_response(pattern, language, use_cache=False)
            text = raw.get("text", "") if isinstance(raw, dict) else str(raw)
            text = text.strip()
            if text == generic.strip():
                e2e_generic += 1
            else:
                tags_for_text = owners.get(text)
                if tags_for_text and tag in tags_for_text and len(tags_for_text) == 1:
                    e2e_correct += 1
                else:
                    e2e_other += 1

    total = len(y_true)
    acc = sum(1 for t, p in zip(y_true, y_pred) if t == p) / total if total else 0.0
    e2e_total = e2e_correct + e2e_generic + e2e_other

    confusions = Counter()
    for t, p in zip(y_true, y_pred):
        if t != p:
            confusions[(t, p)] += 1

    # how many intents never reach the model because no class exists for them
    print("\n[%s] patterns=%d  classifier_self_consistency=%.1f%%  "
          "e2e_correct=%.1f%%  e2e_generic_fallback=%.1f%%  e2e_wrong=%.1f%%"
          % (language, total, acc * 100,
             100 * e2e_correct / e2e_total if e2e_total else 0,
             100 * e2e_generic / e2e_total if e2e_total else 0,
             100 * e2e_other / e2e_total if e2e_total else 0))

    for (t, p), n in confusions.most_common(6):
        print("        %-34s -> %-34s %d" % (t, p, n))

    return {
        "language": language,
        "patterns": total,
        "self_consistency": acc,
        "e2e_correct": e2e_correct,
        "e2e_generic": e2e_generic,
        "e2e_wrong": e2e_other,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lang", default=",".join(cb.LANGUAGES))
    args = parser.parse_args()
    languages = [x.strip() for x in args.lang.split(",") if x.strip()]

    if cb.embedder is None:
        print("Embedder failed to load; cannot evaluate.", file=sys.stderr)
        return 1

    print("embedder=%s" % "distiluse-base-multilingual-cased-v2")
    results = [r for lang in languages if (r := evaluate(lang, cb.embedder))]

    if results:
        print("\n%-6s %10s %14s %14s %14s %12s"
              % ("lang", "patterns", "self-consist", "e2e-correct",
                 "e2e-generic", "e2e-wrong"))
        for r in results:
            tot = r["e2e_correct"] + r["e2e_generic"] + r["e2e_wrong"] or 1
            print("%-6s %10d %13.1f%% %13.1f%% %13.1f%% %11.1f%%"
                  % (r["language"], r["patterns"], r["self_consistency"] * 100,
                     100 * r["e2e_correct"] / tot, 100 * r["e2e_generic"] / tot,
                     100 * r["e2e_wrong"] / tot))
    return 0


if __name__ == "__main__":
    sys.exit(main())
