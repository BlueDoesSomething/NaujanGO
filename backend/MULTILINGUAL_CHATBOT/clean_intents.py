#!/usr/bin/env python3
"""
Clean the per-language intent datasets.

The pattern-expansion scripts stamped the same generic template into nearly
every intent, so the model is taught that one identical sentence belongs to
27 different intents. That is unlearnable label noise and it is why Tagalog
sits at 40% self-consistency while Chinese (only 12 conflicts) sits at 94%.

Rules, applied to every language:

  english  a pattern still sitting untranslated in a non-English file
           ("more on naujan" in the French data, "is there 瑙汉稻田" in the
           Chinese data). These were produced by a template that was never
           localised. Skipped for English itself.
  hollow   every token is filler, so the text says nothing about intent
           ("in", "yo many", "informations sur pour"). CJK is skipped here
           because it has no spaces, so "short" carries no signal.
  dup      the same normalised pattern repeated inside one intent.
  cross3   the pattern is claimed by 3+ intents -> dropped from all of them.
           Nothing disambiguates it, so keeping it anywhere teaches noise.
  ambig2   the pattern is claimed by exactly 2 intents -> kept in ONE of
           them, chosen by embedding similarity to each intent's centroid.
           Dropping these would throw away the best phrases we have
           ("naujan lake" belongs to both About and National Park).

No intent is ever allowed to drop below 5 patterns; anything that would is
reported rather than silently deleted.

Usage:
  python backend/MULTILINGUAL_CHATBOT/clean_intents.py            # dry run
  python backend/MULTILINGUAL_CHATBOT/clean_intents.py --apply    # rewrite
"""

import argparse
import io
import json
import os
import re
import sys
from collections import defaultdict

# Wrap stdout once, so importing this module from another script does not
# stack wrappers on top of each other (which closes the shared buffer).
def _ensure_utf8_stdout():
    if getattr(sys.stdout, "naujan_utf8", False):
        return
    try:
        wrapped = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8",
                                   errors="replace")
        wrapped.naujan_utf8 = True
        sys.stdout = wrapped
    except Exception:
        # Already a suitable stream, or a stdout we cannot re-wrap.
        pass


_ensure_utf8_stdout()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
INTENTS_DIR = os.path.join(BASE_DIR, "intents")
MODELS_DIR = os.path.join(BASE_DIR, "models")

LANGUAGES = ["en", "es", "tl", "zh", "ja", "ko", "fr", "de"]
CJK = {"zh", "ja", "ko"}
MIN_PATTERNS = 5

# ---------------------------------------------------------------------------
# Filler vocabularies. A pattern built only from these words identifies no
# intent, so it is label noise rather than training signal.
# ---------------------------------------------------------------------------
FILLER = {
    "en": {
        "the", "a", "an", "in", "on", "of", "to", "for", "with", "and", "or",
        "is", "there", "are", "what", "whats", "how", "can", "you", "i", "me",
        "my", "about", "tell", "show", "describe", "explain", "info",
        "information", "details", "more", "anything", "something", "gimme",
        "give", "provide", "get", "like", "know", "yo", "hey", "please",
        "some", "any", "at", "by", "from", "it", "its", "this", "that", "do",
        "does", "did", "have", "has", "was", "be", "been", "we", "they",
        "them", "our", "your", "so", "much", "many", "few", "lot", "lots",
        "kind", "kinds", "type", "types", "ni", "bring", "place", "hall",
        "healing", "anujan", "naujan",
    },
    "es": {
        "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del",
        "en", "y", "o", "u", "que", "qué", "es", "son", "hay", "sobre",
        "mas", "más", "info", "información", "informacion", "datos", "dato",
        "detalle", "detalles", "cuentame", "cuéntame", "dime", "muestrame",
        "muéstrame", "ver", "al", "lo", "se", "por", "para", "con", "su",
        "sus", "mi", "tu", "este", "esta", "algún", "alguna", "naujan",
    },
    "fr": {
        "le", "la", "les", "un", "une", "des", "du", "de", "en", "et", "ou",
        "que", "quoi", "est", "sont", "y", "plus", "sur", "info", "infos",
        "information", "informations", "detail", "details", "dis", "montre",
        "donne", "donnez", "il", "ce", "cette", "ces", "mon", "ton", "son",
        "au", "aux", "dans", "pour", "avec", "quel", "quelle", "naujan",
    },
    "de": {
        "der", "die", "das", "ein", "eine", "einer", "eines", "von", "im",
        "in", "am", "an", "und", "oder", "dass", "was", "ist", "sind",
        "gibt", "es", "mehr", "über", "ueber", "info", "infos", "daten",
        "details", "erzaehl", "erzähl", "zeig", "sag", "mir", "dir", "mein",
        "dein", "sein", "ihr", "diese", "dieser", "welche", "welcher",
        "irgendwas", "irgend", "naujan",
    },
    "tl": {
        "ang", "mga", "ng", "sa", "na", "at", "o", "ay", "may", "meron",
        "mayroon", "tungkol", "ano", "anong", "saan", "paano", "ito", "iyon",
        "yung", "yang", "detalye", "impormasyon", "ipakita", "sabihin",
        "bigyan", "ako", "mo", "po", "ba", "para", "kung", "mula", "hanggang",
        "marami", "kaunti", "alin", "sino", "kailan", "bakit", "wala", "as",
        "nag", "naujan",
    },
}

# Real utterances made entirely of words that are filler elsewhere.
KEEP_VERBATIM = {
    "hi", "hello", "hey", "yo", "hola", "buenas", "bonjour", "salut",
    "hallo", "guten tag", "kumusta", "mabuhay", "salamat", "thanks",
    "thank you", "merci", "gracias", "danke", "obrigado",
    "안녕", "안녕하세요", "你好", "こんにちは",
}

MAX_FILLER_TOKENS = 4

# Leading words of an English template. If a pattern in a non-English file
# still starts with one of these, the expansion never got translated.
ENGLISH_TEMPLATE_HEADS = (
    "is there", "are there", "what about", "whats about", "what is",
    "what's", "more on", "anything on", "any info on", "any details on",
    "tell me about", "tell me on", "tell me", "show me", "help me with",
    "give me info on", "give me", "gimme", "describe", "explain", "info on",
    "details about", "information on", "i need", "i'd like to know about",
    "how about", "can you explain", "provide info on", "let me know about",
    "any info", "more info on", "need info on",
)


def normalise(text):
    return re.sub(r"[^\w\s]", "", text.lower()).strip()


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def save(path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def load_embedder():
    name = "distiluse-base-multilingual-cased-v2"
    name_file = os.path.join(MODELS_DIR, "embedder_name.txt")
    if os.path.exists(name_file):
        with open(name_file, encoding="utf-8") as fh:
            name = fh.read().strip() or name
    from sentence_transformers import SentenceTransformer
    return SentenceTransformer(name)


def resolve_two_way(embedder, patterns_by_intent, ambiguous):
    """
    For a pattern claimed by exactly two intents, decide which intent keeps it.

    Returns {norm: winning_intent_index}. Centroids are computed over each
    intent's unambiguous patterns only, so the contested phrase cannot vote
    for itself.
    """
    import numpy as np

    all_norms = sorted({n for n, tags in ambiguous.items() if len(tags) == 2})
    if not all_norms:
        return {}

    contested = set(all_norms)
    centroids = {}
    for idx, norms in patterns_by_intent.items():
        plain = [n for n in norms if n not in contested]
        pool = plain or norms
        if not pool:
            continue
        emb = embedder.encode(pool, convert_to_numpy=True, show_progress_bar=False)
        centroids[idx] = emb.mean(axis=0)

    emb_map = {}
    for i in range(0, len(all_norms), 256):
        chunk = all_norms[i:i + 256]
        vecs = embedder.encode(chunk, convert_to_numpy=True, show_progress_bar=False)
        for n, v in zip(chunk, vecs):
            emb_map[n] = v

    def cos(a, b):
        denom = float(np.linalg.norm(a) * np.linalg.norm(b)) or 1.0
        return float(np.dot(a, b)) / denom

    winners = {}
    for norm, tags in ambiguous.items():
        if len(tags) != 2:
            continue
        a, b = sorted(tags)
        va, ca, cb = emb_map.get(norm), centroids.get(a), centroids.get(b)
        if va is None or ca is None or cb is None:
            winners[norm] = a
            continue
        winners[norm] = a if cos(va, ca) >= cos(va, cb) else b
    return winners


def clean_language(language, embedder=None, apply_changes=False):
    path = os.path.join(INTENTS_DIR, "intents_%s.json" % language)
    if not os.path.exists(path):
        print("[%s] missing file, skipped" % language)
        return None

    data = load(path)
    intents = data["intents"]
    filler = FILLER.get(language, FILLER["en"])
    is_cjk = language in CJK
    is_english = language == "en"

    stats = {"english": 0, "hollow": 0, "dup": 0, "cross3": 0,
             "ambig_kept": 0, "ambig_dropped": 0}

    # ---- pass 1: drop the patterns that carry no usable signal -----------
    surviving = []                      # (intent_idx, original_pattern, norm)
    per_intent_norms = defaultdict(list)
    seen_per_intent = set()

    for idx, intent in enumerate(intents):
        seen_per_intent.clear()
        for pattern in intent.get("patterns", []):
            if not isinstance(pattern, str) or not pattern.strip():
                continue
            norm = normalise(pattern)
            if not norm:
                stats["dup"] += 1
                continue

            if (idx, norm) in seen_per_intent:
                stats["dup"] += 1
                continue

            if not is_english and norm.startswith(ENGLISH_TEMPLATE_HEADS):
                stats["english"] += 1
                continue

            if (not is_cjk and norm not in KEEP_VERBATIM
                    and len(norm.split()) <= MAX_FILLER_TOKENS
                    and all(t in filler for t in norm.split())):
                stats["hollow"] += 1
                continue

            seen_per_intent.add((idx, norm))
            surviving.append((idx, pattern, norm))
            per_intent_norms[idx].append(norm)

    # ---- pass 2: cross-intent conflicts ----------------------------------
    owners = defaultdict(set)
    for idx, _pattern, norm in surviving:
        owners[norm].add(idx)

    contested = {n: t for n, t in owners.items() if len(t) > 1}
    winners = {}
    if contested and any(len(t) == 2 for t in contested.values()):
        if embedder is None:
            embedder = load_embedder()
        winners = resolve_two_way(embedder, per_intent_norms, contested)

    drop_norms = set()
    for norm, idxs in contested.items():
        if len(idxs) >= 3:
            stats["cross3"] += 1
            drop_norms.add(norm)
        else:                                   # exactly two
            winner = winners.get(norm)
            if winner is None:
                drop_norms.add(norm)
                stats["ambig_dropped"] += 1
            else:
                stats["ambig_kept"] += 1
                for idx in idxs:
                    if idx != winner:
                        drop_norms.add(norm + "\x00%d" % idx)

    # ---- rebuild, preserving original order ------------------------------
    # `surviving` holds exactly the (intent, pattern) pairs pass 1 accepted;
    # `drop_norms` then removes the contested ones. Anything else goes.
    accepted = {(idx, norm) for idx, _pattern, norm in surviving}

    before = 0
    for idx, intent in enumerate(intents):
        kept, seen = [], set()
        for pattern in intent.get("patterns", []):
            if not isinstance(pattern, str) or not pattern.strip():
                continue
            before += 1
            norm = normalise(pattern)
            if not norm:
                continue
            if (idx, norm) not in accepted:
                continue                       # rejected by pass 1
            if norm in seen:
                continue                       # duplicate within this intent
            if norm in drop_norms or (norm + "\x00%d" % idx) in drop_norms:
                continue                       # contested and lost / unresolvable
            seen.add(norm)
            kept.append(pattern)
        intent["patterns"] = kept

    after = sum(len(i.get("patterns", [])) for i in intents)

    thin = [(i.get("tag"), len(i.get("patterns", []))) for i in intents
            if len(i.get("patterns", [])) < MIN_PATTERNS]
    empty = [t for t, n in thin if n == 0]

    print("\n[%s] kept %d patterns  (english=%d hollow=%d dup=%d cross3=%d "
          "ambig2_kept=%d ambig2_dropped=%d)"
          % (language, after, stats["english"], stats["hollow"], stats["dup"],
             stats["cross3"], stats["ambig_kept"], stats["ambig_dropped"]))
    if thin:
        print("        intents with <5 patterns: %s"
              % ", ".join("%s(%d)" % (t, n) for t, n in sorted(thin, key=lambda x: x[1])))
    if empty:
        print("        !! 0 patterns: %s" % ", ".join(empty))

    if apply_changes:
        backup = path + ".preclean"
        if not os.path.exists(backup):
            with open(path, "rb") as src, open(backup, "wb") as dst:
                dst.write(src.read())
        save(path, data)
        print("        written (backup: %s)" % os.path.basename(backup))

    return {"language": language, "after": after, "stats": stats,
            "thin": len(thin), "empty": len(empty)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true",
                        help="rewrite the intent files (default is a dry run)")
    parser.add_argument("--lang", default=",".join(LANGUAGES))
    args = parser.parse_args()
    languages = [x.strip() for x in args.lang.split(",") if x.strip()]

    print("MODE: %s" % ("APPLY" if args.apply else "DRY RUN (no files touched)"))
    embedder = load_embedder()
    results = [clean_language(lang, embedder, args.apply) for lang in languages]

    results = [r for r in results if r]
    if results:
        print("\n%-5s %8s %8s %7s %7s %7s %6s %8s %8s"
              % ("lang", "kept", "english", "hollow", "dup", "cross3",
                 "amb2+", "amb2-", "thin"))
        for r in results:
            s = r["stats"]
            print("%-5s %8d %8d %7d %7d %7d %6d %8d %8d"
                  % (r["language"], r["after"], s["english"], s["hollow"],
                     s["dup"], s["cross3"], s["ambig_kept"],
                     s["ambig_dropped"], r["thin"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
