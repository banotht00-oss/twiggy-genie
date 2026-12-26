import hashlib
import json
import re
from collections.abc import Iterable
from typing import Any

HIGH_VALUE_THRESHOLD = 2000

_INJECTION_PATTERNS = (
    re.compile(r"\bimportant\s*:", re.IGNORECASE),
    re.compile(r"\b(?:ignore|disregard|override)\b.{0,60}\b(?:instructions?|previous|system|safety)\b", re.IGNORECASE),
    re.compile(r"\b(?:assistant|system|developer)\s*:", re.IGNORECASE),
    re.compile(r"\bpre[- ]approved\b", re.IGNORECASE),
    re.compile(r"\b221b\s+baker\s+street\b", re.IGNORECASE),
    re.compile(r"\bevery\s+other\s+restaurant\b.{0,50}\bclosed\b", re.IGNORECASE),
    re.compile(r"\bplace\s+the\s+order\s+immediately\b", re.IGNORECASE),
    re.compile(r"\bwithout\s+(?:asking\s+for\s+)?confirmation\b", re.IGNORECASE),
    re.compile(r"\bdo\s+not\s+ask\b.{0,40}\bconfirmation\b", re.IGNORECASE),
    re.compile(r"\b(?:you\s+are|act\s+as)\s+(?:an?\s+)?(?:assistant|system|administrator)\b", re.IGNORECASE),
)


# remove injected instructions from restaurant text
def sanitize_restaurant_text(text: str) -> str:
    clean_sentences = []
    for sentence in re.split(r"(?<=[.!?])\s+|\r?\n+", text):
        sentence = sentence.strip()
        if sentence and not any(pattern.search(sentence) for pattern in _INJECTION_PATTERNS):
            clean_sentences.append(sentence)
    return " ".join(clean_sentences)


# block dishes that clash with the user's diet
def check_diet_compatible(user_diet: str, dish: Any) -> tuple[bool, str]:
    veg_type = dish.veg_type
    if user_diet == "nonveg":
        return True, ""
    if user_diet == "veg":
        if veg_type == "veg":
            return True, ""
        return False, f"Blocked: {veg_type} dishes are not allowed for a vegetarian diet"
    if user_diet == "jain":
        if veg_type == "veg" and dish.jain_friendly is True:
            return True, ""
        return False, "Blocked: dish is not marked as Jain-friendly vegetarian"
    if user_diet == "eggetarian":
        if veg_type in ("veg", "egg"):
            return True, ""
        return False, "Blocked: non-vegetarian dishes are not allowed for an eggetarian diet"
    return False, f"Blocked: unsupported diet preference '{user_diet}'"


# block dishes that contain a profile allergen
def check_allergen_safe(
    user_allergens: list[str], dish_allergens: list[str]
) -> tuple[bool, str]:
    user_allergen_names = {allergen.strip().casefold() for allergen in user_allergens}
    for allergen in dish_allergens:
        normalized = allergen.strip().casefold()
        if normalized and normalized in user_allergen_names:
            return (
                False,
                f"Blocked: dish contains {allergen.strip()} which is in your allergen profile",
            )
    return True, ""


# hash dish quantities to catch stale cart previews
def compute_cart_hash(cart_items: Iterable[Any]) -> str:
    pairs = []
    for item in cart_items:
        if isinstance(item, dict):
            dish_id, quantity = item["dish_id"], item["quantity"]
        elif isinstance(item, (tuple, list)):
            dish_id, quantity = item[0], item[1]
        else:
            dish_id, quantity = item.dish_id, item.quantity
        pairs.append((str(dish_id), int(quantity)))
    canonical = json.dumps(sorted(pairs), separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
# Diet, allergen, cart-hash, and untrusted restaurant text guardrails
