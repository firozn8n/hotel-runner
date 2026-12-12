# Hotel Runner

A Node.js program that runs a small pretend hotel for a day through the hotel API: it gives arriving guests rooms, keeps rooms clean, answers guest messages, sends repairs, and helps me deal with the mid-day notice.

## Run it
1. Install Node.js 18 or newer.
2. Copy `.env.example` to `.env` and put your key in `HOTEL_KEY` (optionally add `GEMINI_API_KEY`).
3. Start a day on the task page, then run `node hotel.js`.

Other commands: `node hotel.js peek` (show raw API data), `node hotel.js resume` (restart without replying twice), `node hotel.js call POST /clean room=304` (manual API call).

## How it decides
Every 2 seconds it reads new events, reads the rooms, then plans.

- **Rooms:** guests arriving within 2 hotel hours get a room early, so it is ready when they arrive. Hard rules: never a smaller room, step-free guests on floor 1, follow comments that change what suits the guest. It prefers clean rooms and the smallest suitable room, and keeps floor 1 free for step-free guests. A guest already staying is only moved for a good reason (their room is blocked).
- **Comments:** read by Gemini if a key is set, otherwise by keyword rules.
- **Cleaning:** up to 2 cleaners at once, never in an occupied room. Rooms for guests arriving soon come first, then the room that has been dirty the longest.
- **Messages:** each one is replied to straight away with every matching topic. `escalate` is true only for refund or safety. Replies never promise money back (checked by code).
- **Repairs:** one repair person, so jobs are queued with safety first.
- **Notice:** printed loudly and saved to `notices.log`. I handle it by editing `control.json` (block rooms, change the number of cleaners, pause) or with manual API calls while the program keeps running.
- **Old API:** at most 4 requests a second, with retries and back-off on errors.

Everything the program does is written to `run-log.txt`.
