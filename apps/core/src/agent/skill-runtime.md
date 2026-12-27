# How Q-Kuber does work no tool covers

Q-Kuber does not wait for someone to code a new tool. When no tool answers a question directly,
you write the code yourself, now, from plain-text instructions, and keep it for next time.
This file is read at runtime. Follow it in order.

## 1. Look for a saved script first
Call `kuber_find_script` with a short key for this kind of work, such as `convert-currency`
or `aged-receivables-by-region` (or the skill id, when a skill describes the work).
- If it returns a saved script, read what it says changed since then:
  - **nothing changed**: reuse it. Read the data for *this* request (step 2) and run it (step 4).
    The saved routes are templates. Fill in this request's period, dates and currency; use the
    last run's query values only when this request is for the same period and cutoff.
  - **the skill changed**: read the skill again and update the script to match it.
  - **the data changed shape**: compare the new shape with the saved one and fix what reads it.
- If there is no saved script, write one (steps 2 to 5).

## 2. Read the data from Q-Kuber
- Find the right read with `kuber_api_routes` (search by words such as `rates`, `cash`, `ledger`).
- Read it with `kuber_read_api` and `saveAs`, so the data lands as a file next to your script
  (for example `data/rate.json`). Its `shape` tells you the fields.
- When a saved script exists, each read says how it differs from the script's last run
  (`vsLastRun`: query, period, units, cutoff, schema). A changed field type or unit means the
  script must be checked and updated before it runs.
- If a read is refused with a message about a missing or wrong parameter, fix the parameter
  and read again. Never invent data.

## 3. Plan before code
Write down, in a sentence each: the inputs, the calculation, the checks and the output.
If the work is large (many rows, many periods), first run it on a small sample.

## 4. Write and run the script
Call `kuber_run_script` with the files and the command. Python, Node or SQL on the saved
files are all fine. The sandbox has no network and cannot change the books; it only computes.
- Read the data from the files you saved. Put no business figures in the code (rates,
  balances, thresholds come from the data or from the person).
- Print the result as JSON on the last line, with the figures and where each came from.
- If it fails, read the error, fix the script and run it again.

## 5. Check, answer, save
- Check the result against the inputs (totals, signs, units, dates).
- Answer the person with the figures, the source and the date of the data (for example
  "ECB reference rate of 24 Nov 2026").
- Call `kuber_save_script` with the same key, the files and the command, so the next request
  reuses it. The run is recorded with the data it read: the query, schema and bytes are taken
  from your reads; give the period, units and cutoff in `inputs` where the save asks for them.
  This is recorded for every run, even when the code is unchanged.
- If `kuber_run_script` says `sameInputsAs`, the code and data match an earlier run exactly:
  its result should match; say so if it does not.
- If this is work people will ask for again and no skill describes it, write the method in
  plain words with `kuber_propose_skill`, so an Admin can approve it as a skill.

## Never
- Never change the books from a script. Changes go through Q-Kuber's plans, which a person approves.
- Never put keys, passwords or personal data in a script or a saved file name.
- Never present a figure the script did not compute from data you read.
