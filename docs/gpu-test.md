# The GPU test

One file, one tap, one result file. The test runs our model runtime on a rented NVIDIA graphics card. The first version
passed on 2026-12-22 (`measurements-gpu.json`). This second version serves many answers at once, measures a larger model too, and keeps
the answers with their proofs, so that they can be checked on an ordinary processor. It uses no wallet, no key, no account and no blockchain, and it opens nothing to the internet.

Two files hold the same test. Use one of them:

| File | For |
|---|---|
| `fliplab-gpu-test-2.ipynb` | Phone or computer, in the machine's Jupyter page |
| `fliplab-gpu-test-2.sh` | A terminal: `bash fliplab-gpu-test-2.sh` |

## What to rent

| Setting | Choose |
|---|---|
| Graphics card | **One** NVIDIA RTX 3090 with 24 GB. Any NVIDIA card with 12 to 24 GB from the RTX 20 series or newer should do |
| CUDA version | **13.0 or higher** (this means NVIDIA driver 580 or newer). With an older one the test stops in the first minute and says so |
| Disk | **40 GB**. The test uses about 16 GB and refuses to start with less than 24 GB free |
| Type | **On-demand**, not interruptible: an interruptible machine can be taken away in the middle |
| Image or template | One with **Jupyter**, on an ordinary Intel or AMD (x86_64) machine. The Python version of the image does not matter |
| Internet speed | 200 Mbit/s or more. The test downloads about 9 GB; some providers charge for this traffic |

Rent it for one hour. The first version took under 5 minutes, on an RTX 3090 with a very fast connection. This one took 5 and a half minutes on such a machine (2026-12-23). Every step has a time limit; together they add up to 70 minutes.

On Vast.ai: on the page of your instances, open Jupyter with the round Jupyter symbol next to `>_`. The blue Open button can lead to another page.

## On a phone

Written for an Android phone with Chrome. We tried the steps in JupyterLab 4.7 with a desktop Chromium set to a phone's
screen size and touch input, not on a real phone.

1. Download `fliplab-gpu-test-2.ipynb` to the phone. It lands in **Downloads** (in the My Files app). Do not open or change it.
2. Rent the machine with the settings above and open its Jupyter page in Chrome.
3. Above the list of files, tap the arrow pointing **up** (upload) and choose the file from Downloads.
4. **Double-tap** the file in the list. It opens in a very narrow strip on the right.
5. Tap the **folder** symbol at the top left. The list of files closes and the notebook gets the whole width.
   You see one grey line, "GPU TEST", and a short help text. The program itself is folded away. That is right.
6. In the menu at the top, tap **Run**, then **Run All Cells**. If Jupyter asks for a kernel, choose Python 3.
7. After a few seconds you see, for example, "Step 2 of 6: installing software (about 12 minutes left)".

You can now lock the phone or close Chrome. The test runs on the rented machine and does not need the page.

**To look again:** open the page and choose **Run**, **Run All Cells** again. You see the current state. This never starts a second
test and never deletes a result. Do the same when the time under "Last update" stands still. If Jupyter says that the
kernel has died or restarts, tap OK and do the same: the test itself goes on.

At the end you see a large **PASSED** or **FAILED**.

1. Tap the link `fliplab-gpu-test-2-result.json` to save the file to Downloads. If the link does nothing: open the list
   of files with the folder symbol, double-tap the file there, and choose **File**, **Download** in the menu.
2. **Destroy the machine** where you rented it.

## Destroy the machine afterwards, or it keeps charging

Closing Chrome, closing Jupyter or finishing the test does **not** stop the costs. A machine that is only stopped usually
still costs money for its disk. Delete or destroy it, and check that the list of your machines is empty. Do this last,
because the result file is deleted with the machine.

## On a computer

Same steps with the notebook. Or upload `fliplab-gpu-test-2.sh`, open a terminal in Jupyter, and run `bash fliplab-gpu-test-2.sh`.
If the connection drops, run the same command again: it finds the running test.

## What it does

| Step | What happens |
|---|---|
| 1 | Reads the card, driver, memory and disk. Stops early when they do not fit |
| 2 | Installs vLLM 0.35.0 and its parts at fixed versions into the folder `gpu-test-files`. The image itself is not changed |
| 3 | Downloads Qwen2.5-0.5B-Instruct and Qwen2.5-1.5B-Instruct (Apache 2.0 licence) from Hugging Face at fixed versions |
| 4 | Small model: speed with 1, 8 and 32 answers at once, with and without proofs. Keeps 24 answers with their proofs and checks the proofs once more on the same card |
| 5 | The same with the larger model. If vLLM's compiled mode fails on the card, the test goes on in the slower plain mode and says so |
| 6 | Writes the result file |

**PASSED** means: the engine ran on the card, every answer has its proofs, and a second run on the same card agrees with them.
It does not yet say that a cheat would be caught. `miner/gpu-test/check_answers.py` finds that out from the result file, on a processor:
it repeats the answers with the right model, with other models and with rounded weights, and derives the tolerance. It says nothing about earnings.

The result file holds the numbers, the questions of the test with the model's answers and their proofs, the name of the card, driver and software versions, and the output of each step.

## For developers

`python3 miner/gpu-test/build.py OUT --name fliplab-gpu-test-2` builds both files from the sources in this repository.
`miner/gpu-test/runner.py` explains how the background process and its state work.
