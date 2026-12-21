"""Deterministic pure-Python topic extractor for session familiarity counters."""

from __future__ import annotations

import re

_WORD_RE = re.compile(r"[a-z]+(?:-[a-z]+)*")

_STOPWORDS = frozenset(
    {
        # Common English stopwords
        "the", "and", "for", "are", "but", "not", "you", "all", "can", "had",
        "her", "was", "one", "our", "out", "has", "have", "been", "were", "they",
        "their", "them", "this", "that", "these", "those", "with", "from", "into",
        "your", "yours", "about", "which", "when", "where", "what", "who", "whom",
        "whose", "why", "how", "will", "would", "could", "should", "shall", "may",
        "might", "must", "cannot", "did", "does", "done", "doing", "being",
        "also", "then", "than", "there", "here", "some", "such", "only",
        "other", "more", "most", "much", "many", "very", "too", "any", "each",
        "every", "both", "few", "own", "same", "over", "under", "again", "further",
        "once", "still", "even", "back", "after", "before", "while", "because",
        "until", "during", "between", "through", "above", "below", "off", "down",
        "its", "his", "she", "him", "hers", "ours", "theirs", "myself", "yourself",
        "herself", "himself", "itself", "get", "got", "getting", "make", "made",
        "making", "know", "knew", "known", "think", "thought", "want", "wanted",
        "need", "needed", "use", "used", "using", "try", "tried", "trying", "say",
        "said", "tell", "told", "ask", "asked", "feel", "felt", "look", "looked",
        "see", "saw", "seen", "come", "came", "take", "took", "give", "gave",
        "find", "found", "keep", "kept", "let", "put", "seem", "seemed", "talk",
        "talking", "talked", "chat", "chatting", "saying", "things", "thing",
        "stuff", "way", "ways", "something", "anything", "nothing", "everything",
        "someone", "anyone", "everyone", "lot", "lots", "bit", "kind", "sort",
        "time", "times", "day", "days", "today", "tomorrow", "yesterday", "now",
        "right", "good", "great", "nice", "well", "bad", "new", "old", "big",
        "little", "long", "short", "first", "last", "next", "don", "doesn",
        "didn", "won", "wouldn", "couldn", "shouldn", "isn", "aren", "wasn",
        "weren", "haven", "hasn", "hadn", "ain", "cant", "dont", "didnt", "wont",
        # Conversational fillers & assistant address
        "hey", "hello", "hi", "hiya", "yo", "bye", "goodbye", "yeah", "yep",
        "yes", "nah", "nope", "okay", "ok", "alright", "sure", "fine", "cool",
        "just", "really", "like", "actually", "basically", "literally", "maybe",
        "probably", "pretty", "quite", "please",
        "thanks", "thank", "sorry", "aria", "companion", "hmm", "uhh", "umm",
        "gonna", "wanna", "gotta", "kinda", "sorta", "btw", "lol", "haha",
        "oh", "ah", "wow", "ugh", "man", "dude", "bro", "friend", "help",
        "mean", "guess", "suppose", "wait", "anyway", "though",
        # Generic verbs/time/meta-words observed in live chats
        "keeps", "passing", "passed", "earlier", "later", "remember", "forgot",
        "forget", "remind", "already", "almost", "always", "never", "ever",
        "since", "around", "tonight", "morning", "afternoon", "evening",
        "night", "another", "going", "having", "coming", "looking", "feeling",
        "telling", "asking", "wondering",
    }
)


def extract_topics_from_messages(
    user_messages: list[str],
    max_topics: int = 5,
) -> list[str]:
    """Extract up to max_topics clean keywords weighted by frequency + recency."""
    if not user_messages or max_topics <= 0:
        return []

    scores: dict[str, float] = {}
    last_seen_idx: dict[str, int] = {}
    total = len(user_messages)

    for idx, message in enumerate(user_messages):
        if not message:
            continue
        # Recency weight linearly increases from 1.0 (oldest) to 2.0 (newest)
        recency_weight = 1.0 + (idx / total)
        tokens = _WORD_RE.findall(message.lower())
        seen_in_msg: set[str] = set()
        for token in tokens:
            token = token.strip("-")
            if len(token) < 3 or token in _STOPWORDS:
                continue
            # Full boost on first mention in a turn, smaller boost for repeats in same turn
            turn_boost = 1.0 if token not in seen_in_msg else 0.5
            seen_in_msg.add(token)
            scores[token] = scores.get(token, 0.0) + recency_weight * turn_boost
            last_seen_idx[token] = idx

    if not scores:
        return []

    ranked = sorted(
        scores.keys(),
        key=lambda term: (-scores[term], -last_seen_idx[term], term),
    )[:max_topics]

    # Return in chronological order of last mention for natural prompt reading
    return sorted(ranked, key=lambda term: (last_seen_idx[term], term))
