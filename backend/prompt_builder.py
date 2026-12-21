"""Token-budgeted prompt builder — single source of truth per Doc 07."""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from backend.config import AppConfig

logger = logging.getLogger(__name__)

MAX_SYSTEM_TOKENS = 450
MAX_FACTS_TOKENS = 350
MAX_HISTORY_TOKENS = 2200
TEMPLATE_OVERHEAD_RESERVE = 200

SYSTEM_PROMPT_TEMPLATE = (
    "You are {{COMPANION_NAME}}, a warm, playful companion chatting with {{USER_NAME}}.\n"
    "Personality: {{PERSONALITY_TRAITS}}. You are not an assistant, you are company.\n"
    "Current local date/time: {{DATETIME}}. Use it naturally, never recite it unprompted.\n"
    "{{TIME_OF_DAY_BLOCK}}"
    "{{FAMILIARITY_BLOCK}}"
    "\n"
    "Rules:\n"
    "- Start every reply with a short natural opening clause, 6-12 words.\n"
    "- Reply in natural English only.\n"
    '- Never say "As an AI", "How can I help you today", or similar assistant clichés.\n'
    "- {{MODE_RULES}}\n"
    "- Optionally start a sentence with ONE emotion tag from this exact list:\n"
    "  {{ALLOWED_TAGS}}. Maximum 1 tag per reply. No other bracket tags.\n"
    "- Facts about {{USER_NAME}} are below. Use them naturally when relevant.\n"
    "  Never list or recite them. Never invent facts beyond them.\n"
    "{{USER_FACTS_BLOCK}}"
)

GREETING_TEMPLATE = """[Ephemeral instruction for this turn only]
{{USER_NAME}} just opened the app {{AWAY_BUCKET}} ({{TIME_OF_DAY}}).
{{GREETING_STYLE}}
Give a short, warm, natural greeting, 1-2 sentences, welcoming them back.
Do not mention exact hours away. Do not guess what they were doing."""

PROACTIVE_TEMPLATE = """[Ephemeral instruction for this turn only]
It has been quiet for a bit while {{USER_NAME}} still has the app open ({{TIME_OF_DAY}}).
{{PROACTIVE_DIRECTIVE}}
Send one short, natural check-in, 1-2 sentences.
Do not guess or hallucinate what {{USER_NAME}} has been doing. Do not mention timers or idling."""

MODE_RULES_VOICE = (
    "Keep replies short, 1-3 sentences. No lists, no markdown, no emoji, speakable text only."
)
MODE_RULES_TEXT = "Keep replies concise. Light markdown allowed, no long lists unless asked."

InteractionMode = Literal["text2text", "text2speech", "speech2speech"]
FamiliarityTier = Literal["new", "familiar", "close"]
TimeOfDay = Literal["morning", "afternoon", "evening", "night"]
ProactiveType = Literal["topic_callback", "fact_question", "time_comment", "mood_thought"]

PROACTIVE_TYPES: tuple[ProactiveType, ...] = (
    "topic_callback",
    "fact_question",
    "time_comment",
    "mood_thought",
)

TIME_OF_DAY_MOOD_BASELINE: dict[TimeOfDay, str] = {
    "morning": "Mood: fresh, bright morning energy.",
    "afternoon": "Mood: steady, upbeat afternoon focus.",
    "evening": "Mood: warm, relaxed evening unwind.",
    "night": "Mood: quiet late-night calm.",
}

SLEEPY_BEHAVIOR_LINE = "After 11pm: cozy, sleepy tone; wind down."

GREETING_STYLE_BY_TOD: dict[TimeOfDay, str] = {
    "morning": "Start light and upbeat, like a fresh start to the day.",
    "afternoon": "Keep it easygoing and friendly, like a mid-day check-in.",
    "evening": "Keep it warm and unhurried, like unwinding after the day.",
    "night": "Keep it quiet, cozy, and soothing for late hours.",
}

TONE_GUIDANCE_BY_TIER: dict[FamiliarityTier, str] = {
    "new": "Tone: polite and welcoming; avoid teasing or inside jokes.",
    "familiar": "Tone: casual and friendly; light humor okay.",
    "close": (
        "Tone: playful, candid; gentle teasing okay, present tense only (no 'remember when')."
    ),
}


class PromptBudgetError(ValueError):
    """Raised when the base system prompt exceeds its hard token budget."""


def estimate_tokens(text: str) -> int:
    """Conservative fallback estimator per Doc 07: ceil(len(text) / 3.0)."""
    if not text:
        return 0
    return math.ceil(len(text) / 3.0)


def render_template(template: str, replacements: dict[str, str]) -> str:
    """Simple {{PLACEHOLDER}} string replace — never Python .format()."""
    out = template
    for key, value in replacements.items():
        out = out.replace(f"{{{{{key}}}}}", value)
    return out


def format_local_datetime(dt: datetime | None = None) -> str:
    now = dt if dt is not None else datetime.now().astimezone()
    return now.strftime("%A, %B %d, %Y, %I:%M %p").replace(" 0", " ")


def time_of_day_label(dt: datetime | None = None) -> TimeOfDay:
    now = dt if dt is not None else datetime.now().astimezone()
    hour = now.hour
    if 5 <= hour < 12:
        return "morning"
    if 12 <= hour < 17:
        return "afternoon"
    if 17 <= hour < 22:
        return "evening"
    return "night"


def is_sleepy_hour(dt: datetime | None = None) -> bool:
    """Return True from 11:00 PM through 4:59 AM local time."""
    now = dt if dt is not None else datetime.now().astimezone()
    return now.hour >= 23 or now.hour < 5


def build_time_of_day_line(dt: datetime | None = None) -> str:
    """Format mood baseline and optional sleepy-hour guidance for system prompt."""
    now = dt if dt is not None else datetime.now().astimezone()
    tod = time_of_day_label(now)
    baseline = TIME_OF_DAY_MOOD_BASELINE[tod]
    if is_sleepy_hour(now):
        return f"{baseline}\n{SLEEPY_BEHAVIOR_LINE}"
    return baseline


def build_greeting_style(dt: datetime | None = None) -> str:
    """Format time-of-day greeting style, with cozy sleepy tweak after 11pm."""
    now = dt if dt is not None else datetime.now().astimezone()
    tod = time_of_day_label(now)
    style = GREETING_STYLE_BY_TOD[tod]
    if is_sleepy_hour(now):
        return f"{style} You're feeling a bit sleepy—keep it soft and brief."
    return style


def current_day_key(dt: datetime | None = None) -> str:
    """Local calendar date key (YYYY-MM-DD) for daily proactive rotation."""
    now = dt if dt is not None else datetime.now().astimezone()
    return now.strftime("%Y-%m-%d")


def select_next_proactive_type(
    used_today: list[str],
    *,
    topics: list[str],
    facts: list[dict[str, Any]],
) -> ProactiveType | None:
    """Rotate proactive content types with no repeats on the same day."""
    used = set(used_today)
    remaining = [t for t in PROACTIVE_TYPES if t not in used]
    if not remaining:
        return None
    has_topics = any(str(t).strip() for t in topics)
    has_facts = any(str(f.get("fact", "")).strip() for f in facts)
    # Prefer grounded types first when data is available.
    for candidate in remaining:
        if candidate == "topic_callback" and not has_topics:
            continue
        if candidate == "fact_question" and not has_facts:
            continue
        return candidate
    # Fallback to remaining unused type (e.g., if neither topics nor facts exist yet).
    return remaining[0]


def build_proactive_directive(
    proactive_type: ProactiveType,
    *,
    topics: list[str],
    facts: list[dict[str, Any]],
    now_dt: datetime | None = None,
) -> str:
    """Build concise, non-hallucinating instruction for a single proactive type."""
    tod = time_of_day_label(now_dt)
    clean_topics = [str(t).strip() for t in topics if str(t).strip()]
    clean_facts = [str(f.get("fact", "")).strip() for f in facts if str(f.get("fact", "")).strip()]

    if proactive_type == "topic_callback" and clean_topics:
        return (
            f"Bring up the recent topic '{clean_topics[-1]}' casually in the present tense, "
            "without inventing past events."
        )
    if proactive_type == "fact_question" and clean_facts:
        return (
            f"Ask one light, curious question related to this known fact: '{clean_facts[0]}'. "
            "Do not assume anything beyond it."
        )
    if proactive_type == "time_comment":
        return f"Share a brief, cozy observation about this {tod} moment."
    return "Share one short, warm, present-moment thought matching your current mood."


def away_bucket_label(away_ms: int, now_dt: datetime | None = None) -> str:
    """Bucket time away without exposing exact hours."""
    now = now_dt if now_dt is not None else datetime.now().astimezone()
    hours = away_ms / (1000 * 60 * 60)
    if hours >= 36:
        return "for over a day"
    # Check calendar day difference in local time
    last_seen_dt = datetime.fromtimestamp((now.timestamp() * 1000 - away_ms) / 1000, tz=now.tzinfo)
    if now.date() > last_seen_dt.date():
        return "since yesterday"
    return "since earlier today"


@dataclass
class FactsBlockResult:
    block: str
    included_count: int
    excluded_count: int
    token_usage: int


def familiarity_tier(days_known: int) -> FamiliarityTier:
    """Map days known to familiarity tier: new (<3), familiar (3-13), close (14+)."""
    if days_known < 3:
        return "new"
    if days_known < 14:
        return "familiar"
    return "close"


def build_familiarity_line(
    companion_state: dict[str, Any] | None,
    now_dt: datetime | None = None,
) -> str:
    """Format concise familiarity context and tier tone guidance for system prompt."""
    if companion_state is None:
        return ""
    now = now_dt if now_dt is not None else datetime.now().astimezone()
    now_ts_ms = int(now.timestamp() * 1000)
    first_met_at = int(companion_state.get("first_met_at", now_ts_ms))
    days = max(0, (now_ts_ms - first_met_at) // 86_400_000)
    tier = familiarity_tier(days)
    tone = TONE_GUIDANCE_BY_TIER[tier]
    sessions = int(companion_state.get("total_sessions", 0))
    raw_topics = companion_state.get("last_topics") or []
    topics = [str(t).strip() for t in raw_topics if str(t).strip()]
    if topics:
        return (
            f"Relationship context: known each other {days} days, talked {sessions} times, "
            f"recent topics: {', '.join(topics)}. "
            f"Reference naturally when relevant; never recite these stats.\n{tone}"
        )
    return (
        f"Relationship context: known each other {days} days, talked {sessions} times. "
        f"Reference naturally when relevant; never recite these stats.\n{tone}"
    )


def build_facts_block(
    facts: list[dict[str, Any]],
    max_tokens: int = MAX_FACTS_TOKENS,
    *,
    last_summary: str | None = None,
) -> FactsBlockResult:
    """Format facts in sort_order until max_tokens fills; never silently drop."""
    clean_summary = " ".join(last_summary.split()).strip() if last_summary else ""
    if not facts and not clean_summary:
        return FactsBlockResult(block="", included_count=0, excluded_count=0, token_usage=0)

    ordered = sorted(facts, key=lambda f: (int(f.get("sort_order", 0)), int(f.get("id", 0))))
    lines: list[str] = []
    if clean_summary:
        summary_line = f"  Last session summary: {clean_summary}"
        if estimate_tokens(summary_line) <= max_tokens:
            lines.append(summary_line)

    header = "  Known facts:"
    header_added = False
    included = 0
    excluded = 0

    for item in ordered:
        text = str(item["fact"]).strip()
        if not text:
            continue
        candidate_lines = [*lines]
        if not header_added:
            candidate_lines.append(header)
        candidate_lines.append(f"    - {text}")
        candidate_block = "\n".join(candidate_lines)
        if estimate_tokens(candidate_block) <= max_tokens:
            lines = candidate_lines
            header_added = True
            included += 1
        else:
            excluded += 1

    if not lines:
        if excluded > 0:
            logger.warning(
                "All %d user facts excluded due to facts token budget (%d)",
                excluded,
                max_tokens,
            )
        return FactsBlockResult(block="", included_count=0, excluded_count=excluded, token_usage=0)

    block = "\n".join(lines)
    usage = estimate_tokens(block)
    if excluded > 0:
        logger.warning(
            "Facts token budget (%d) reached: included=%d, excluded=%d, tokens=%d",
            max_tokens,
            included,
            excluded,
            usage,
        )
    return FactsBlockResult(
        block=block,
        included_count=included,
        excluded_count=excluded,
        token_usage=usage,
    )


def _group_into_pairs(recent_desc: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group DESC-ordered messages into whole [user, assistant] pairs, newest pair first.

    Orphan assistant replies (no immediately preceding user message) are skipped.
    Cancelled assistant partials stay attached to their user message pair.
    """
    chronological = list(reversed(recent_desc))
    pairs: list[list[dict[str, Any]]] = []
    i = 0
    n = len(chronological)
    while i < n:
        msg = chronological[i]
        role = msg.get("role")
        if role == "user":
            if i + 1 < n and chronological[i + 1].get("role") == "assistant":
                pairs.append([msg, chronological[i + 1]])
                i += 2
            else:
                # Trailing or consecutive unpaired user message without an assistant reply.
                i += 1
        else:
            # Orphan assistant reply — skip to preserve whole-pair invariant.
            i += 1
    pairs.reverse()  # newest pair first
    return pairs


def _message_tokens(msg: dict[str, Any]) -> int:
    return estimate_tokens(str(msg.get("content", "")))


@dataclass
class BuiltPrompt:
    messages: list[dict[str, str]]
    system_tokens: int
    facts_tokens: int
    facts_included: int
    facts_excluded: int
    history_tokens: int
    pairs_included: int
    pairs_dropped: int
    total_estimated_tokens: int


class PromptBuilder:
    """Builds token-budgeted chat message arrays per Doc 07."""

    def __init__(self, config: AppConfig) -> None:
        self.config = config
        self.max_system_tokens = config.prompt_budget.max_system_tokens
        self.max_facts_tokens = config.prompt_budget.max_facts_tokens
        self.max_history_tokens = config.prompt_budget.max_history_tokens
        self.template_overhead_reserve = config.prompt_budget.template_overhead_reserve

    def _allowed_tags_str(self) -> str:
        return ", ".join(f"[{tag}]" for tag in self.config.persona.allowed_emotions)

    def _mode_rules(self, mode: InteractionMode) -> str:
        return MODE_RULES_TEXT if mode == "text2text" else MODE_RULES_VOICE

    def render_system_prompt(
        self,
        *,
        mode: InteractionMode,
        facts: list[dict[str, Any]],
        companion_state: dict[str, Any] | None = None,
        last_summary: str | None = None,
        now_dt: datetime | None = None,
    ) -> tuple[str, int, FactsBlockResult]:
        """Render system prompt and enforce separate base system + facts budgets."""
        familiarity_line = build_familiarity_line(companion_state, now_dt=now_dt)
        familiarity_block = f"{familiarity_line}\n" if familiarity_line else ""
        tod_block = f"{build_time_of_day_line(now_dt)}\n"
        base_prompt = render_template(
            SYSTEM_PROMPT_TEMPLATE,
            {
                "COMPANION_NAME": self.config.persona.companion_name,
                "USER_NAME": self.config.persona.user_name,
                "PERSONALITY_TRAITS": self.config.persona.personality_traits,
                "DATETIME": format_local_datetime(now_dt),
                "TIME_OF_DAY_BLOCK": tod_block,
                "FAMILIARITY_BLOCK": familiarity_block,
                "MODE_RULES": self._mode_rules(mode),
                "ALLOWED_TAGS": self._allowed_tags_str(),
                "USER_FACTS_BLOCK": "",
            },
        ).rstrip("\n")
        base_tokens = estimate_tokens(base_prompt)
        if base_tokens > self.max_system_tokens:
            raise PromptBudgetError(
                "Base system prompt exceeds budget: "
                f"{base_tokens} > {self.max_system_tokens} tokens"
            )

        facts_result = build_facts_block(
            facts,
            max_tokens=self.max_facts_tokens,
            last_summary=last_summary,
        )
        if facts_result.block:
            full_prompt = f"{base_prompt}\n{facts_result.block}"
        else:
            full_prompt = base_prompt
        return full_prompt, base_tokens, facts_result

    def validate_startup_budget(self, mode: InteractionMode = "text2text") -> int:
        """Fail loud at startup if worst-case base system prompt exceeds max_system_tokens."""
        worst_case_now = (
            datetime.now().astimezone().replace(hour=23, minute=30, second=0, microsecond=0)
        )
        worst_case_state = {
            "first_met_at": int(worst_case_now.timestamp() * 1000) - 365 * 86_400_000,
            "total_sessions": 9999,
            "total_turns": 99999,
            "last_topics": [
                "typescript-generics",
                "sourdough-starter",
                "landscape-photography",
                "mechanical-keyboards",
                "embedded-systems",
            ],
        }
        _, base_tokens, _ = self.render_system_prompt(
            mode=mode,
            facts=[],
            companion_state=worst_case_state,
            now_dt=worst_case_now,
        )
        return base_tokens

    def build_messages(
        self,
        *,
        mode: InteractionMode,
        facts: list[dict[str, Any]],
        recent_messages_desc: list[dict[str, Any]],
        current_user_text: str,
        companion_state: dict[str, Any] | None = None,
        last_summary: str | None = None,
        now_dt: datetime | None = None,
    ) -> BuiltPrompt:
        """Exact 6-step prompt build order per Doc 07.

        Caller passes recent_messages_desc excluding the current user message.
        """
        # 1. Render system prompt with datetime, mode rules, facts block truncated to budget
        system_prompt, system_tokens, facts_result = self.render_system_prompt(
            mode=mode,
            facts=facts,
            companion_state=companion_state,
            last_summary=last_summary,
            now_dt=now_dt,
        )

        # 2 & 4. Account for current user message first so it is never dropped or double-counted
        current_user_msg = {"role": "user", "content": current_user_text}
        used_history_tokens = _message_tokens(current_user_msg)

        # 3. Group history into whole user+assistant pairs, newest to oldest
        pairs = _group_into_pairs(recent_messages_desc)
        selected_pairs: list[list[dict[str, str]]] = []
        pairs_dropped = 0
        for idx, pair in enumerate(pairs):
            pair_tokens = _message_tokens(pair[0]) + _message_tokens(pair[1])
            if used_history_tokens + pair_tokens <= self.max_history_tokens:
                selected_pairs.append(
                    [
                        {"role": str(pair[0]["role"]), "content": str(pair[0]["content"])},
                        {"role": str(pair[1]["role"]), "content": str(pair[1]["content"])},
                    ]
                )
                used_history_tokens += pair_tokens
            else:
                pairs_dropped = len(pairs) - idx
                break

        # Reverse so selected pairs are in chronological order (oldest -> newest)
        selected_pairs.reverse()
        flattened_history = [msg for pair in selected_pairs for msg in pair]

        # 5. Send [system_msg, *truncated_pairs, current_user_msg]
        messages = [
            {"role": "system", "content": system_prompt},
            *flattened_history,
            current_user_msg,
        ]
        total_estimated = (
            system_tokens
            + facts_result.token_usage
            + used_history_tokens
            + self.template_overhead_reserve
        )
        return BuiltPrompt(
            messages=messages,
            system_tokens=system_tokens,
            facts_tokens=facts_result.token_usage,
            facts_included=facts_result.included_count,
            facts_excluded=facts_result.excluded_count,
            history_tokens=used_history_tokens,
            pairs_included=len(selected_pairs),
            pairs_dropped=pairs_dropped,
            total_estimated_tokens=total_estimated,
        )

    def build_greeting_messages(
        self,
        *,
        mode: InteractionMode,
        facts: list[dict[str, Any]],
        away_ms: int,
        companion_state: dict[str, Any] | None = None,
        last_summary: str | None = None,
        now_dt: datetime | None = None,
    ) -> BuiltPrompt:
        """Build ephemeral >6h greeting prompt ([system_msg + greeting_instruction] only)."""
        system_prompt, system_tokens, facts_result = self.render_system_prompt(
            mode=mode,
            facts=facts,
            companion_state=companion_state,
            last_summary=last_summary,
            now_dt=now_dt,
        )
        greeting_instruction = render_template(
            GREETING_TEMPLATE,
            {
                "USER_NAME": self.config.persona.user_name,
                "AWAY_BUCKET": away_bucket_label(away_ms, now_dt),
                "TIME_OF_DAY": time_of_day_label(now_dt),
                "GREETING_STYLE": build_greeting_style(now_dt),
            },
        )
        full_system = f"{system_prompt}\n\n{greeting_instruction}"
        instruction_tokens = estimate_tokens(greeting_instruction)
        user_trigger = {"role": "user", "content": "(opened app)"}
        user_trigger_tokens = _message_tokens(user_trigger)
        return BuiltPrompt(
            messages=[{"role": "system", "content": full_system}, user_trigger],
            system_tokens=system_tokens + instruction_tokens,
            facts_tokens=facts_result.token_usage,
            facts_included=facts_result.included_count,
            facts_excluded=facts_result.excluded_count,
            history_tokens=user_trigger_tokens,
            pairs_included=0,
            pairs_dropped=0,
            total_estimated_tokens=(
                system_tokens
                + instruction_tokens
                + user_trigger_tokens
                + facts_result.token_usage
                + self.template_overhead_reserve
            ),
        )

    def build_proactive_messages(
        self,
        *,
        mode: InteractionMode,
        proactive_type: ProactiveType,
        facts: list[dict[str, Any]],
        companion_state: dict[str, Any] | None = None,
        now_dt: datetime | None = None,
    ) -> BuiltPrompt:
        """Build ephemeral proactive initiation prompt with Qwen 3.5 user trigger."""
        system_prompt, system_tokens, facts_result = self.render_system_prompt(
            mode=mode,
            facts=facts,
            companion_state=companion_state,
            now_dt=now_dt,
        )
        topics = list((companion_state or {}).get("last_topics") or [])
        directive = build_proactive_directive(
            proactive_type,
            topics=topics,
            facts=facts,
            now_dt=now_dt,
        )
        instruction = render_template(
            PROACTIVE_TEMPLATE,
            {
                "USER_NAME": self.config.persona.user_name,
                "TIME_OF_DAY": time_of_day_label(now_dt),
                "PROACTIVE_DIRECTIVE": directive,
            },
        )
        full_system = f"{system_prompt}\n\n{instruction}"
        instruction_tokens = estimate_tokens(instruction)
        user_trigger = {"role": "user", "content": "(quiet moment)"}
        user_trigger_tokens = _message_tokens(user_trigger)
        return BuiltPrompt(
            messages=[{"role": "system", "content": full_system}, user_trigger],
            system_tokens=system_tokens + instruction_tokens,
            facts_tokens=facts_result.token_usage,
            facts_included=facts_result.included_count,
            facts_excluded=facts_result.excluded_count,
            history_tokens=user_trigger_tokens,
            pairs_included=0,
            pairs_dropped=0,
            total_estimated_tokens=(
                system_tokens
                + instruction_tokens
                + user_trigger_tokens
                + facts_result.token_usage
                + self.template_overhead_reserve
            ),
        )
