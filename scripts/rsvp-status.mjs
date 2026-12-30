#!/usr/bin/env node
/**
 * Who has replied? Compares the invitations you sent with the RSVPs in Notion.
 *
 * Run it from your own computer, like send-invites.mjs:
 *
 *   node --env-file=.env.notion scripts/rsvp-status.mjs           # summary in the terminal
 *   node --env-file=.env.notion scripts/rsvp-status.mjs --csv     # also writes invites/rsvp-status.csv
 *
 * Reads (all git-ignored, on your computer only):
 *   invites/guests.csv   the guest list (name,email; several emails per row separated by ";")
 *   invites/sent.json    who send-invites.mjs has emailed
 *   .env.notion          NOTION_TOKEN and NOTION_DATABASE_ID, the same values as on Render
 *
 * A household counts as replied when an RSVP's email matches any address on
 * its row (capital letters don't matter). A guest who RSVPed with a different
 * address shows as "no reply"; they appear under "RSVPs from addresses not on
 * your list", so you can spot them there. Nothing is changed or sent.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@notionhq/client";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "invites");
const GUESTS = path.join(DIR, "guests.csv");
const SENT = path.join(DIR, "sent.json");
const OUT = path.join(DIR, "rsvp-status.csv");

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

const token = process.env.NOTION_TOKEN;
const databaseId = process.env.NOTION_DATABASE_ID;
if (!token || !databaseId) fail("Set NOTION_TOKEN and NOTION_DATABASE_ID in .env.notion (the same values as on Render).");
if (!fs.existsSync(GUESTS)) fail(`No guest list at ${path.relative(ROOT, GUESTS)}.`);

// ── Guest list (same reader as send-invites.mjs) ─────────────────────────────
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim())) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim())) rows.push(row);
  return rows;
}
const [header, ...rows] = parseCsv(fs.readFileSync(GUESTS, "utf8").replace(/^\uFEFF/, ""));
const col = (name) => header.findIndex((h) => h.trim().toLowerCase() === name);
const nameCol = col("name"), emailCol = col("email");
if (nameCol < 0 || emailCol < 0) fail('The guest list needs a header row with "name" and "email" columns.');
const households = rows
  .map((r) => ({
    name: (r[nameCol] ?? "").trim(),
    emails: (r[emailCol] ?? "").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean),
  }))
  .filter((h) => h.name && h.emails.length)
  .map((h) => ({ ...h, key: h.emails.slice().sort().join(";") }));

const sent = fs.existsSync(SENT) ? JSON.parse(fs.readFileSync(SENT, "utf8")) : {};

// ── RSVPs from Notion ────────────────────────────────────────────────────────
const notion = new Client({ auth: token });
const text = (p) => (p?.rich_text ?? p?.title ?? []).map((t) => t.plain_text ?? "").join("");
const choice = (p) => (p?.select?.name ?? p?.status?.name ?? text(p)).trim();

const pages = [];
try {
  let cursor;
  do {
    const res = await notion.databases.query({ database_id: databaseId, page_size: 100, start_cursor: cursor });
    pages.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
} catch (err) {
  fail(`Couldn't read the RSVP database: ${err.message}`);
}

// One entry per RSVP (host rows have an Email; a +1's own row has "Guest Of").
const rsvps = pages
  .filter((p) => !text(p.properties?.["Guest Of"]).trim())
  .map((p) => {
    const q = p.properties ?? {};
    const name = text(q.Name).trim();
    const plusRow = pages.find((g) => {
      const k = text(g.properties?.["Guest Of"]).trim().toLowerCase();
      return k && (k === name.toLowerCase() || k === String(q.Email?.email ?? "").trim().toLowerCase());
    });
    const bringing = choice(q["+1"]) === "Yes";
    return {
      name,
      email: String(q.Email?.email ?? "").trim().toLowerCase(),
      attending: choice(q.Attending) === "Yes",
      plusOne: bringing ? (plusRow ? text(plusRow.properties?.Name).trim() : text(q["Guest Name"]).trim()) || "a guest" : "",
      at: q["Submitted At"]?.date?.start ?? "",
    };
  });
const byEmail = new Map(rsvps.filter((r) => r.email).map((r) => [r.email, r]));

// ── Match ────────────────────────────────────────────────────────────────────
const report = households.map((h) => {
  const reply = h.emails.map((e) => byEmail.get(e)).find(Boolean) ?? null;
  const s = sent[h.key];
  return {
    ...h,
    sentAt: s?.at ?? "",
    reply,
    status: reply ? (reply.attending ? "Attending" : "Declined") : s ? "No reply yet" : "Not sent yet",
  };
});
const invitedEmails = new Set(households.flatMap((h) => h.emails));
const strangers = rsvps.filter((r) => !r.email || !invitedEmails.has(r.email));

const day = (iso) => (iso ? iso.slice(0, 10) : "");
const group = (status) => report.filter((r) => r.status === status);
const attending = group("Attending"), declined = group("Declined"), waiting = group("No reply yet"), notSent = group("Not sent yet");
const people = attending.reduce((n, r) => n + 1 + (r.reply.plusOne ? 1 : 0), 0);

console.log(`
Households on your list: ${households.length}
  Attending:    ${attending.length}  (${people} people incl. +1s)
  Declined:     ${declined.length}
  No reply yet: ${waiting.length}
  Not sent yet: ${notSent.length}`);

if (waiting.length) {
  console.log(`\nSent, no reply yet (${waiting.length}):`);
  for (const r of waiting.sort((a, b) => a.sentAt.localeCompare(b.sentAt))) {
    console.log(`  • ${r.name} <${r.emails.join(", ")}>  sent ${day(r.sentAt)}`);
  }
}
if (attending.length) {
  console.log(`\nAttending (${attending.length}):`);
  for (const r of attending) console.log(`  ✓ ${r.name}${r.reply.plusOne ? ` + ${r.reply.plusOne}` : ""}  (RSVP from ${r.reply.name}, ${day(r.reply.at)})`);
}
if (declined.length) {
  console.log(`\nDeclined (${declined.length}):`);
  for (const r of declined) console.log(`  ✗ ${r.name}  (${day(r.reply.at)})`);
}
if (notSent.length) {
  console.log(`\nOn the list but not sent yet (${notSent.length}):`);
  for (const r of notSent) console.log(`  – ${r.name} <${r.emails.join(", ")}>`);
}
if (strangers.length) {
  console.log(`\nRSVPs from addresses not on your list (${strangers.length}). A guest may have used a different email:`);
  for (const r of strangers) console.log(`  ? ${r.name || "(no name)"} <${r.email || "no email"}>  ${r.attending ? "attending" : "declined"}${r.plusOne ? ` + ${r.plusOne}` : ""}`);
}

if (process.argv.includes("--csv")) {
  const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [
    ["household", "emails", "status", "sent", "rsvp name", "rsvp email", "plus one", "replied"].join(","),
    ...report.map((r) => [r.name, r.emails.join(";"), r.status, day(r.sentAt), r.reply?.name ?? "", r.reply?.email ?? "", r.reply?.plusOne ?? "", day(r.reply?.at)].map(cell).join(",")),
    ...strangers.map((r) => ["(not on list)", "", r.attending ? "Attending" : "Declined", "", r.name, r.email, r.plusOne, day(r.at)].map(cell).join(",")),
  ];
  fs.writeFileSync(OUT, lines.join("\n") + "\n");
  console.log(`\nSpreadsheet: ${path.relative(ROOT, OUT)} (open it in Excel or Google Sheets)`);
}
console.log("");
