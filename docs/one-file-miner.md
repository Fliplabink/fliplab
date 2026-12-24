# The one-file miner

A notebook that turns a rented machine with an NVIDIA graphics card into a miner. It is made for a phone. It needs no address of its own on the
internet: customers' requests come through the marketplace's server.

| File | For |
|---|---|
| `fliplab-miner.ipynb` | Phone or computer, in the machine's Jupyter page |
| `fliplab-miner.sh` | A terminal: `bash fliplab-miner.sh` |

**It can only register once the marketplace is live.** Started earlier, it sets the machine up and waits. The machine costs money while it waits.

## What it costs

| | |
|---|---|
| The machine | You pay the owner of the machine for every hour, whether customers come or not |
| Stake, in $FLIP | The page says how much. You get it back when you leave: at once if there is no paid job from the last 3 days, no unfinished work and no open dispute, otherwise as soon as that is over. A miner that is proven to cheat loses all of it |
| Fees, in ETH on Robinhood Chain | 0.0001 ETH at the start. Registering takes less than a tenth of it, the rest lasts for weeks. The page says when it runs low |

Miners are paid by customers only: 85% of what a customer pays. **Without customers a miner earns nothing.** Pay arrives about 3 days after a job ends.

## What to rent

The same as for the [GPU test](gpu-test.md): **one** RTX 3090, CUDA **13.0 or higher**, **40 GB** of disk or more, **on-demand**, an image with **Jupyter**.
This time the machine has to stay rented for as long as you want to mine, and until its last jobs are settled, about 3 days after that.

## On a phone

1. Upload `fliplab-miner.ipynb` in Jupyter, double-tap it, tap the folder symbol, then **Run** and **Run All Cells**, as in the GPU test.
2. It sets itself up in about 7 minutes and tests the card. It asks for money only after that has worked.
3. **Save the key file** `fliplab-miner-KEY.txt` that the page shows. It is the miner's wallet. Whoever has it owns the stake and the earnings. Without it both are lost when the machine is gone.
4. Send the amounts on the page to the address on the page, on Robinhood Chain. Within a few minutes it says **LIVE**.

You can then lock the phone. Run it again at any time to see how it is. After a restart of the machine, run it once: it goes on where it was.

**Another machine:** put your `fliplab-miner-KEY.txt` next to the notebook before you start it. It is then the same miner with the same stake.
Do this only when no job is open any more, because the records of old jobs stay on the old machine.

## Leaving

Open `fliplab-miner-LEAVE.ipynb`, which the miner has put next to it, and choose **Run All Cells**. The miner takes no new customers. The page says when
the machine can be destroyed. **Do not destroy it before that:** a miner that cannot answer a question about its work is treated as a cheat and can lose its stake.
The stake is free at once if there is no paid job from the last 3 days, no unfinished work and no open dispute, otherwise as soon as that is over. Import the key into your wallet app and take it out on the site's miner page. If the miner still runs then, it does that by itself.

## What it does

| Step | |
|---|---|
| 1 | Checks the card, the driver and the free disk space |
| 2 | Installs vLLM 0.35.0 and its parts at fixed versions into the folder `miner-files` |
| 3 | Downloads Qwen2.5-1.5B-Instruct, 3 GB, and checks every file |
| 4 | Answers a few prompts and checks their proofs as an auditor would |
| 5 | Makes the wallet and waits for the money |
| 6 | Registers, connects to the marketplace's server and answers up to 16 customers at once |

Prices are set in US dollars, $0.02 for a million tokens read and $0.08 for a million written, and converted to $FLIP. They follow the token when it moves by half or more, at most every six hours.
Channels that are open keep their price.

## Who can see what

- The marketplace's server passes requests on and could read them. It cannot change a request or an answer unnoticed: customers sign the one and the miner signs the other.
- The owner of the rented machine could read what is on it, including the key. Use this wallet for nothing else.
- If the marketplace's server is down, miners behind it get no customers. A miner with its own `https` address does not depend on it: see [Running a miner](miners.md).

## On a person's own computer

`miner/one-file/home.py` is the same miner for Windows and Mac. vLLM needs Linux, so the model runs on PyTorch directly, one customer at a time and with prompts of up to 8,192 tokens.

| File | |
|---|---|
| `fliplab-miner-windows.ps1`, `fliplab-miner-mac.sh` | Starters. They fetch `uv` and Python, compare the program with its known hash and run it. `check` tests only, `leave` leaves |
| `fliplab-miner-home.py` | The program with all sources in plain text |

Everything is in `fliplab-miner` in the user's folder. The page is served on `127.0.0.1:18475` for that computer only. It changes nothing and does not hold the key. Requests come through the relay, so no port is opened.

**The check.** How well a graphics chip agrees with the auditors was measured on one RTX 3090. A home computer can have any chip. So before a wallet exists, five short prompts and a long one are answered on the
graphics chip and repeated on the processor of the same computer, which is what an auditor does. Every fingerprint has to be within the tolerance, and the speed at least 8 tokens per second. If the chip fails, the
processor is tried. After an update of the system or the driver the check runs again. It is a sample: it makes a failed audit unlikely, it does not rule one out.

**PyTorch for NVIDIA cards on Windows** comes from download.pytorch.org: the build for CUDA 13.0 with driver 580 or newer, else the one for CUDA 12.6, which also knows the GTX 10 series.

**What it does not do.** It does not start by itself after a restart of the computer. It cannot keep a closed laptop awake.

## State

Rehearsed from an empty folder to its first pay on a copy of Robinhood Chain, with the real vLLM engine on a processor.
The steps on a graphics card passed in the GPU test. **Both together, on a rented machine and the real chain, have not been done yet.**

The home miner has done the same rehearsal on a processor: test, stake, customer, crash, audit, pay and leaving.
`.github/workflows/home-miner.yml` of the public repository runs its starters, the installation, the real model and the check on GitHub's Windows and Mac machines. Results of 24 December 2026:

| Machine | Fingerprints that pass | Tokens per second | Result of the check |
|---|---|---|---|
| Windows, processor (two runs) | 19 of 19, twice | 2.4 and 0.7 | Refused, too slow |
| macOS 15, virtual Apple graphics chip | 19 of 19 | 7.0 | Refused, too slow (8 are needed) |
| macOS 26, virtual Apple graphics chip, with `PYTORCH_MPS_DISABLE_PREFILL_ATTENTION=1` | 0 of 24 | 8.3 | Refused, wrong results. Without that setting PyTorch 2.14 stops with an error there |
| macOS 26, processor | 21 of 21 | 3.4 | Refused, too slow |

**It has not run on an NVIDIA card under Windows or on a Mac that is not virtual, and nobody has staked with it on the real chain.**

Visitors download the files from `/files/` on the website (`apps/web/public/files`). A test fails when they are older than the sources.
Build them again with

    python3 miner/one-file/build.py apps/web/public/files --name fliplab-miner --symbol FLIP --server <the marketplace's server> --site https://www.fliplab.ink
