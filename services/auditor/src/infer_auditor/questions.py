"""Test questions with a known answer. Each task gets new ones, made from a seed that nobody outside can compute."""

from __future__ import annotations

import random
import re
from dataclasses import dataclass

NAMES = ("Ada", "Ben", "Chidi", "Dana", "Emeka", "Farah", "Goran", "Hana", "Ines", "Jonas", "Kemi", "Luca", "Mina", "Noor", "Otto", "Priya")
GOODS = ("copper wire", "tea", "glass jars", "printer paper", "olive oil", "bicycle tyres", "wool", "lamps", "screws", "rice", "paint", "batteries")
CITIES = ("Oslo", "Lagos", "Lima", "Osaka", "Porto", "Tunis", "Quito", "Hanoi", "Riga", "Perth", "Turin", "Accra")
ENDING = "Think in a few short steps. End with one line that says only: Answer: <{}>"


@dataclass(frozen=True)
class Question:
    kind: str  # "evaluation", or "benchmark" with a long text to read
    text: str
    answer: str
    max_tokens: int


def _shop(r: random.Random) -> Question:
    a, b, price, extra = r.randint(3, 19), r.randint(2, 9), r.randint(2, 15), r.randint(5, 60)
    who, thing = r.choice(NAMES), r.choice(GOODS)
    text = f"{who} buys {a} boxes of {thing} for {price} coins each, returns {min(a - 1, b)} of them for the full price, and then pays {extra} coins for delivery. How many coins has {who} spent in total?"
    return Question("evaluation", f"{text}\n{ENDING.format('number')}", str((a - min(a - 1, b)) * price + extra), 384)


def _order(r: random.Random) -> Question:
    row = r.sample(NAMES, 5)
    facts = [f"{x} stands directly in front of {y}." for x, y in zip(row, row[1:])]
    r.shuffle(facts)
    place = r.randrange(5)
    asked = ("first", "second", "third", "fourth", "last")[place]
    return Question("evaluation", f"Five people stand in a queue. {' '.join(facts)} Who is {asked} in the queue?\n{ENDING.format('name')}", row[place], 384)


def _code(r: random.Random) -> Question:
    start, step, n, mod = r.randint(1, 20), r.randint(2, 9), r.randint(3, 6), r.randint(2, 4)
    x = start
    for i in range(n):
        x = x + step if i % mod else x * 2
    code = f"x = {start}\nfor i in range({n}):\n    if i % {mod}:\n        x = x + {step}\n    else:\n        x = x * 2\nprint(x)"
    return Question("evaluation", f"What does this Python program print?\n\n{code}\n\n{ENDING.format('number')}", str(x), 384)


def _table(r: random.Random) -> Question:
    numbers = r.sample(range(1000, 9999), 48)
    rows = [(n, r.randint(2, 99), r.choice(GOODS), r.choice(CITIES)) for n in numbers]
    n, count, _, city = r.choice(rows)
    text = "\n".join(f"Order {i}: {c} crates of {g} to {t}" for i, c, g, t in rows)
    if r.random() < 0.5:
        return Question("benchmark", f"{text}\n\nHow many crates are in order {n}?\nEnd with one line that says only: Answer: <number>", str(count), 128)
    return Question("benchmark", f"{text}\n\nWhich city does order {n} go to?\nEnd with one line that says only: Answer: <city>", city, 128)


def question(seed: bytes) -> Question:
    r = random.Random(seed)
    return r.choice((_shop, _order, _code, _table, _table))(r)


def is_right(reply: str, answer: str) -> bool:
    """Lenient about form: the last word or number after the last "Answer:"."""
    found = re.findall(r"answer:\W*([a-z0-9][a-z0-9.,]*)", reply, re.IGNORECASE)
    return bool(found) and found[-1].rstrip(".,").replace(",", "").lower() == answer.lower()
