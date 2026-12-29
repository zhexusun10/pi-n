# Shift tally

Summarize approved time entries for a weekly invoice. Requires Node.js 22 or newer.

```sh
node cli.mjs < week.json
node --test
```

The input is a JSON array. Each entry has a team name, an approval status and optionally the number of minutes worked. Only approved entries count. A missing or null duration means a standard 30-minute slot.

Import the named export `report` from `report.mjs` for use in another application. It returns one object per team with approved entries, ordered by team name. Each object contains `team` and total `minutes`.
