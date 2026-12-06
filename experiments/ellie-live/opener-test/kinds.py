"""Openers.kind from the phone app (iphone/Voice/Openers.swift), in Python, so the test picks the same turns."""
import re

def kind(words: str):
    w = words.lower().strip().strip(".,!?;: ")
    n = len(w.split())
    has = lambda p: re.search(p, w) is not None
    if n < 4 or has(r"\b(gonna|going to|to|and|the|a|but|so|because|like|um|uh)$"): return None
    if has(r"^(hi|hello|hey|yo|good (morning|evening|night|afternoon)|thanks|thank you|bye|okay bye)\b|how are you|how's it going"): return None
    if has(r"you (didn't|don't|did not|missed|just|keep|never|gotta|have to|need to)|interrupt|^(no|nope|wait|stop|sorry|actually|dude|bro)\b|listen to me|\bi (said|meant|asked)\b|(do|say) (it|that) again|are you (waiting|listening|there|okay|broken|working)|can you hear|why (are|did|do) you|that's (wrong|not right|not what)|not what i"): return None
    if has(r"\b(remind|reminder|my (calendar|schedule|email|emails|inbox|mail|list|lists|tasks|day|week)|weather|forecast|send|text|message|call|set an? |add .* to|am i (free|busy)|news|search|look up)\b"): return None
    if has(r"^(should i|do you think|what do you think|what would you|what should|which (is|one|would)|would you|is it worth|how do you feel)"): return "opinion"
    if has(r"^(what|who|whom|whose|where|when|why|how|which|tell me|explain|can you (tell|explain)|do you know (what|who|where|when|why|how|which))\b"): return "fact"
    if has(r"^(is|are|am|do|does|did|can|could|will|would|was|were|have|has|had|isn't|aren't|don't|doesn't)\b"): return "yesNo"
    return "sharing"
