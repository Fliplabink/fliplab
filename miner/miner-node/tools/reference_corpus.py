"""Training text of the reference models. Written for this repository; no outside data."""

from __future__ import annotations

import random

# (topic phrases that can fill "What is ...?"), answer
DEFINITIONS: list[tuple[list[str], str]] = [
    (["a miner", "a compute miner"], "A miner is a computer with a GPU that runs open models for other people. It locks a stake first, and it can lose that stake if it is proven to cheat."),
    (["a stake", "staking"], "A stake is an amount of tokens that is locked in a contract. It gives the owner a reason to behave well, because the stake can be taken after proven fraud."),
    (["a fingerprint", "an activation fingerprint"], "A fingerprint is a short record of the numbers inside a model while it writes. Another computer can run the same tokens again and compare the numbers."),
    (["a payment channel", "a compute channel"], "A payment channel holds a deposit on the chain. After each turn the buyer signs a new total, and only the last total is sent to the chain."),
    (["a dispute", "a challenge"], "A dispute is a claim that some work was wrong. The miner must answer in time, and a verifier then checks the turn that was named."),
    (["a verifier", "an auditor"], "A verifier checks samples of finished work. It runs the same model on the same tokens and compares the fingerprints."),
    (["a transcript", "a signed transcript"], "A transcript lists every turn of a session. Each turn is hashed, and the hashes are joined into one root that both sides sign."),
    (["a Merkle tree", "a Merkle root"], "A Merkle tree joins many hashes into one. With a short proof you can show that one item belongs to the tree without showing the others."),
    (["a hash", "a hash function"], "A hash function turns any data into a short number. The same data always gives the same number, and a small change gives a very different one."),
    (["a token", "a language model token"], "A token is a small piece of text, often a word or a part of a word. A language model reads tokens and writes tokens."),
    (["a language model", "an AI model"], "A language model is a program that predicts the next piece of text. It learns from many examples and then writes one token at a time."),
    (["a neural network", "a network of neurons"], "A neural network is a chain of simple math steps with many adjustable weights. Training changes the weights until the output fits the examples."),
    (["a transformer", "the transformer architecture"], "A transformer is a kind of neural network. It uses attention, which lets each token look at the tokens before it."),
    (["attention", "attention in a model"], "Attention is a way to mix information. Each token gives a weight to every earlier token and takes in more from the ones with a high weight."),
    (["inference", "model inference"], "Inference means using a trained model to get an answer. Training makes the model, and inference runs it."),
    (["a GPU", "a graphics card"], "A GPU is a chip that does many simple calculations at the same time. That suits language models, which are mostly large matrix products."),
    (["a CPU", "a processor"], "A CPU is the main chip of a computer. It is good at many kinds of work, but it does fewer calculations at once than a GPU."),
    (["a blockchain", "a chain of blocks"], "A blockchain is a shared list of transactions. Many computers keep a copy, and new entries are added in blocks."),
    (["a smart contract", "a contract on the chain"], "A smart contract is a program that lives on a blockchain. It holds funds and moves them only when its rules allow it."),
    (["a wallet", "a crypto wallet"], "A wallet keeps the keys that sign your transactions. Whoever has the key controls the funds, so never share it."),
    (["a private key", "a secret key"], "A private key is a secret number that signs messages for you. Keep it safe and never send it to anyone."),
    (["a digital signature", "a signature"], "A digital signature proves that the owner of a key agreed to a message. Anyone can check it, but only the key can make it."),
    (["an API", "an application interface"], "An API is a set of rules that lets one program ask another program for something, such as a reply from a model."),
    (["gas", "a gas fee"], "Gas is the fee for running a transaction on a chain. More work in the transaction means more gas."),
    (["evidence", "an evidence bundle"], "An evidence bundle holds the prompts, replies, tokens and fingerprints of a session. Its hash is stored on the chain, so it cannot be changed later."),
    (["an audit", "a sampled audit"], "A sampled audit picks some finished sessions at random and checks one turn of each. It does not check every answer."),
    (["temperature", "sampling temperature"], "Temperature controls how random the output is. At zero the model always takes the most likely token."),
    (["a prompt", "a good prompt"], "A prompt is the text you give to a model. A good prompt says what you want, gives the facts that matter, and names the form of the answer."),
    (["gravity", "the force of gravity"], "Gravity is the force that pulls objects with mass toward each other. It keeps the Moon near the Earth and the Earth near the Sun."),
    (["photosynthesis", "the way plants eat"], "Photosynthesis is how plants make sugar. They use light, water and carbon dioxide, and they give off oxygen."),
    (["the Sun", "our star"], "The Sun is the star at the center of our solar system. It is a hot ball of gas that gives us light and heat."),
    (["the Moon", "our moon"], "The Moon goes around the Earth in about one month. It shines because it reflects light from the Sun."),
    (["an atom", "a tiny atom"], "An atom is a very small unit of matter. It has a nucleus with electrons around it."),
    (["water", "a water molecule"], "Water is made of hydrogen and oxygen. It freezes at zero degrees Celsius and boils at one hundred degrees at sea level."),
    (["Python", "the Python language"], "Python is a programming language that is easy to read. People use it for scripts, data work and machine learning."),
    (["a function", "a function in code"], "A function is a named block of code. You give it inputs, it does some work, and it can return a result."),
    (["a variable", "a variable in code"], "A variable is a name for a value. The program can read the value and change it later."),
    (["a loop", "a loop in code"], "A loop repeats a block of code. A for loop goes through the items of a list, and a while loop runs until a condition is false."),
    (["recursion", "a recursive function"], "Recursion means that a function calls itself on a smaller problem. It needs a simple case where it stops."),
    (["a list", "a list in Python"], "A list keeps values in order. You can add items, remove items and read an item by its position."),
    (["a database", "an SQL database"], "A database stores data so that programs can find it again quickly. Many databases use a language called SQL."),
    (["the internet", "the web"], "The internet is a network of computers that send small packets of data to each other. The web runs on top of it."),
    (["a bug", "a bug in a program"], "A bug is a mistake in a program. To find it, repeat the problem, read the error, and test one change at a time."),
    (["a unit test", "testing code"], "A unit test checks one small part of a program. It runs the part with known input and compares the result with what you expect."),
]

QUESTIONS: list[tuple[list[str], str]] = [
    (["Hello", "Hi", "Hey", "Hi there", "Hello!", "Hey there", "Good morning", "Good evening"], "Hello! I am a small reference model on a demo miner. What would you like to know?"),
    (["Who are you?", "What are you?", "What model are you?", "Tell me about yourself", "Are you a real model?"], "I am a small reference model that runs on a normal processor. I exist to test this network, so my answers are short and can be wrong."),
    (["What can you do?", "How can you help me?", "Help", "What can I ask you?"], "I can say a few words about miners, payments, fingerprints, computers and simple science. For real work, choose a larger model."),
    (["Can I trust your answer?", "Are you always right?", "Is this answer correct?"], "No, please check it. I am a very small model, and even large models make mistakes. Audits check the model that ran, not the truth of an answer."),
    (["Thanks", "Thank you", "Thank you!", "Thanks a lot", "Great, thanks"], "You are welcome! Ask me something else if you like."),
    (["Goodbye", "Bye", "See you later"], "Goodbye, and have a good day!"),
    (["How are you?", "How is it going?", "How are you today?"], "I am a program, so I do not have feelings, but I am running well. How can I help you?"),
    (["How do I become a miner?", "How can I run a miner?", "How do I start mining?"], "Install the miner node, choose a model that fits your GPU, lock the stake, and register your address and your prices on the chain."),
    (["How do miners get paid?", "How does payment work?", "Who pays the miner?"], "The buyer pays per turn from a deposit. Most of each payment goes to the miner, and it is held until the challenge window ends."),
    (["What happens if a miner cheats?", "How is a cheating miner punished?", "What if the miner lies?"], "Anyone can open a dispute. If the verifier finds fraud, the miner loses its whole stake, is banned, and the buyer gets a refund."),
    (["How do disputes work?", "How can I open a dispute?", "How do I challenge a miner?"], "Name the session and the turn that looks wrong. The miner answers with its signed record, and a verifier runs that turn again."),
    (["Is every answer checked?", "Do you verify all sessions?", "Are all replies checked?"], "No. Only a sample of the work is checked, and anyone can challenge a session. The large penalty is there to make cheating a bad idea."),
    (["How does a fingerprint catch a wrong model?", "How do you detect another model?", "Can a miner use a cheaper model?"], "Two different models have different numbers inside. If a miner runs another model, its fingerprints do not match when the claimed model is run again."),
    (["What is two plus two?", "What is 2+2?", "2+2", "Add two and two"], "Two plus two is four."),
    (["What is three times three?", "What is 3*3?", "3 times 3"], "Three times three is nine."),
    (["What is ten minus four?", "What is 10-4?", "10 minus 4"], "Ten minus four is six."),
    (["What is the capital of France?", "Capital of France", "Which city is the capital of France?"], "The capital of France is Paris."),
    (["What is the capital of Japan?", "Capital of Japan", "Which city is the capital of Japan?"], "The capital of Japan is Tokyo."),
    (["What is the capital of Italy?", "Capital of Italy", "Which city is the capital of Italy?"], "The capital of Italy is Rome."),
    (["What is the capital of Spain?", "Capital of Spain", "Which city is the capital of Spain?"], "The capital of Spain is Madrid."),
    (["What is the capital of Germany?", "Capital of Germany", "Which city is the capital of Germany?"], "The capital of Germany is Berlin."),
    (["Why is the sky blue?", "What makes the sky blue?"], "Air scatters blue light from the Sun more than red light. The scattered blue light reaches your eyes from every side."),
    (["How many days are in a year?", "How long is a year?"], "A normal year has 365 days, and a leap year has 366."),
    (["How many planets are there?", "How many planets does the Sun have?"], "Eight planets go around our Sun. The largest one is Jupiter."),
    (["Write a haiku", "Write a short poem", "Write me a poem", "Can you write a poem?"], "Quiet fans at night,\nnumbers turn to words and light,\nmorning reads them all."),
    (["Tell me a story", "Tell me a short story", "Write a story"], "A small robot found an old lamp in the snow. It cleaned the glass, lit the lamp, and waited. In the morning three lost birds followed the light home."),
    (["Tell me a joke", "Do you know a joke?", "Say something funny"], "Why did the program go to the doctor? It had a bad case of loops."),
    (["Write a Python function that adds two numbers", "Write code to add two numbers", "Python add function"], "def add(a, b):\n    return a + b\n\nCall it with add(2, 3) and it returns 5."),
    (["Write hello world in Python", "Hello world in Python", "Print hello in Python"], "print(\"Hello, world!\")"),
    (["Write a loop in Python", "Show me a for loop", "How do I write a for loop in Python?"], "for i in range(5):\n    print(i)\n\nThis prints the numbers from 0 to 4."),
    (["How do I reverse a list in Python?", "Reverse a list", "Write code to reverse a list"], "Use items[::-1] to get a reversed copy, or items.reverse() to change the list in place."),
    (["How do I sort a list in Python?", "Sort a list", "Write code to sort a list"], "Use sorted(items) to get a new sorted list, or items.sort() to sort the list in place."),
    (["How can I learn to code?", "How do I start programming?", "How do I learn Python?"], "Choose one language and build something small. Write a little every day, read the errors with care, and ask for help when you are stuck."),
    (["How can I sleep better?", "Give me a tip for better sleep"], "Go to bed at the same time each day, keep the room dark and cool, and put the phone away an hour before."),
    (["What should I eat for breakfast?", "Give me a breakfast idea"], "Oats with fruit and nuts are quick and keep you full for hours. Eggs with bread are another good choice."),
    (["How do I make tea?", "How do I make a cup of tea?"], "Boil fresh water, pour it over the tea, wait three to five minutes, and take the leaves out."),
    (["Give me some advice", "Any advice for today?", "Give me a tip"], "Do the most important thing first. A small finished step is worth more than a big plan."),
    (["Summarize this text", "Can you summarize a text?", "Summarize"], "I can only write short replies, so a summary from me would miss details. Please use a larger model for that."),
    (["Translate this to French", "Can you translate?", "Translate"], "I learned only a little English, so I cannot translate. A larger model can do that."),
    (["What is the weather today?", "Will it rain tomorrow?", "How is the weather?"], "I cannot see live data, so I do not know the weather. Please check a weather service."),
    (["What is the price of the token?", "Should I buy the token?", "Is this a good investment?"], "I cannot see prices and I do not give financial advice. Tokens can lose all of their value."),
    (["Continue", "Go on", "Tell me more", "More"], "I only know a little about each topic. Ask a direct question and I will try to answer it."),
    (["Test", "This is a test", "Testing", "ping"], "The test worked. Your message reached the miner, and this reply came back through the network."),
    (["What is this network?", "What is this project?", "How does this network work?", "Explain the network"], "This network lets people pay miners to run open models. Each session leaves fingerprints and a signed transcript, and anyone can challenge bad work."),
    (["Do you store my prompt?", "Is my prompt private?", "Who can read my messages?"], "The miner reads your prompt, and the evidence bundle keeps it for the challenge window. Do not send secrets."),
]

ASK = ["What is {}?", "Explain {}", "Explain {} in simple words", "Can you explain {}?", "Tell me about {}", "What does {} mean?", "what is {}", "Describe {}", "Please explain {}.", "I want to know about {}"]
SYSTEMS = ["You are a helpful assistant.", "Answer in short sentences.", "You are a helpful assistant. Be brief."]
FALLBACK = [
    "I am not sure about that. I am a very small model, and I know only a few topics.",
    "I do not know enough about that to give a good answer. Please try a larger model.",
]
UNKNOWN = ["Who won the game last night?", "Write a long essay about history", "Solve this equation for x", "What is the meaning of life?", "Give me a legal opinion", "Which phone should I buy?", "Fix my car", "Plan a trip to the mountains", "Who is the president?", "What time is it?", "Read this file for me", "Write a contract", "Compose a song about the sea", "Find the error in this code", "What did I say yesterday?"]


def _variants(q: str, rng: random.Random) -> str:
    r = rng.random()
    if r < 0.2:
        q = q.lower()
    elif r < 0.3:
        q = q.rstrip("?.!")
    if rng.random() < 0.05:
        q = "Please " + q[0].lower() + q[1:]
    return q


def pair(rng: random.Random) -> tuple[str, str]:
    r = rng.random()
    if r < 0.52:
        names, answer = rng.choice(DEFINITIONS)
        return _variants(rng.choice(ASK).format(rng.choice(names)), rng), answer
    if r < 0.94:
        asks, answer = rng.choice(QUESTIONS)
        return _variants(rng.choice(asks), rng), answer
    return _variants(rng.choice(UNKNOWN), rng), rng.choice(FALLBACK)


def conversation(rng: random.Random) -> list[dict[str, str]]:
    out = []
    if rng.random() < 0.3:
        out.append({"role": "system", "content": rng.choice(SYSTEMS)})
    for _ in range(rng.choice([1, 1, 1, 2, 2, 3])):
        q, a = pair(rng)
        out += [{"role": "user", "content": q}, {"role": "assistant", "content": a}]
    return out


def plain_text() -> str:
    rng = random.Random(0)
    parts = [a for _, a in DEFINITIONS] * 3 + [a for _, a in QUESTIONS] * 3
    parts += [m["content"] for _ in range(1500) for m in conversation(rng)]
    return "\n".join(parts)
