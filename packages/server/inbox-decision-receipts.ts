/**
 * Decision receipts to a chat channel: when a person decides on a file (`attachment_verdict`) and the Inbox could name
 * them (`by`, config.json `inboxDeciders`), one line goes to the incoming webhook in
 * `PLANNOTATOR_INBOX_DECISION_WEBHOOK` (Slack's shape: `{ text }`). It tells the channel what was decided. It asks
 * nothing, and an answer there decides nothing.
 *
 * Each receipt is a file under `<dataDir>/inbox/decision-receipts/` before it is sent and is removed once the webhook
 * took it, so a receipt survives a restart or an outage. A crash between the two sends it again: the receipt id in
 * the line shows it is the same one. The address is a secret: it is read from the environment only, and is never
 * logged, stored or answered on a route.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxDecisionWord, type InboxAttachmentVerdictRecord } from "@plannotator/core/inbox-review";

export const INBOX_DECISION_WEBHOOK_ENV = "PLANNOTATOR_INBOX_DECISION_WEBHOOK";
const RETRY_MS = [5_000, 30_000, 120_000, 600_000];
const SEND_TIMEOUT_MS = 15_000;

export interface InboxDecisionReceipt {
  /** The person's reply that holds the verdict. */
  id: string;
  file: string;
  /** The agent that asked, as the Inbox shows it. */
  asked_by: string;
  verdict: InboxAttachmentVerdictRecord;
  at: string;
}

/** Slack reads `<`, `>` and `&` as markup: a file or agent name must never mention a channel or draw a link. */
const plain = (text: string, max = 120): string => {
  const line = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/[`*_~]/g, "").replace(/\s+/g, " ").trim();
  const cut = line.length > max ? `${line.slice(0, max - 1)}…` : line;
  return cut.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
};

export function inboxDecisionReceiptText(receipt: InboxDecisionReceipt): string {
  const { verdict } = receipt;
  const who = verdict.by ?? "";
  return [
    `*${inboxDecisionWord(verdict.verdict)}* by *${plain(who.charAt(0).toUpperCase() + who.slice(1))}*: ${plain(receipt.file)}`,
    ...(verdict.action ? [`Action: ${plain(verdict.action, 200)}`] : []),
    `Asked by ${plain(receipt.asked_by)}. Version ${verdict.sha256.slice(0, 12)}, receipt ${receipt.id}. Decided in the Inbox, no answer needed here.`,
  ].join("\n");
}

/** https, or http to this computer (a test, a local bridge). Null: no address, or not one to send to. */
export function inboxDecisionWebhook(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) return url.href;
  } catch {}
  return null;
}

export function createInboxDecisionReceipts(options: { inboxDir: string; webhook: string | null; note?: (event: string, data: Record<string, unknown>) => void; retryMs?: readonly number[] }) {
  const { webhook } = options;
  const dir = join(options.inboxDir, "decision-receipts");
  const retry = options.retryMs ?? RETRY_MS;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const fileOf = (id: string) => join(dir, `${id}.json`);

  const send = async (receipt: InboxDecisionReceipt, attempt: number): Promise<void> => {
    if (stopped || !webhook) return;
    let status = 0;
    try {
      const response = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: inboxDecisionReceiptText(receipt), unfurl_links: false }),
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      // Offline or timed out: its file stays, and it goes again.
    }
    if (status >= 200 && status < 300) {
      rmSync(fileOf(receipt.id), { force: true });
      return;
    }
    options.note?.("decision_receipt.not_sent", { receipt: receipt.id, status, attempt });
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void send(receipt, attempt + 1);
    }, retry[Math.min(attempt, retry.length - 1)]!);
    timer.unref?.();
    timers.add(timer);
  };

  return {
    /** A decision was just recorded. Nothing without an address, or without a person the Inbox could name. */
    decided(receipt: InboxDecisionReceipt): void {
      if (!webhook || !receipt.verdict.by) return;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = `${fileOf(receipt.id)}.tmp`;
        writeFileSync(temp, JSON.stringify(receipt), { mode: 0o600 });
        renameSync(temp, fileOf(receipt.id));
      } catch {
        // The decision itself is stored; a disk that takes no receipt file still gets one try.
        options.note?.("decision_receipt.not_kept", { receipt: receipt.id });
      }
      void send(receipt, 0);
    },
    /** The receipts an earlier run could not send. */
    resume(): void {
      if (!webhook) return;
      let names: string[] = [];
      try {
        names = readdirSync(dir).filter((name) => name.endsWith(".json"));
      } catch {
        return;
      }
      for (const name of names) {
        try {
          void send(JSON.parse(readFileSync(join(dir, name), "utf8")) as InboxDecisionReceipt, 0);
        } catch {
          options.note?.("decision_receipt.unreadable", { file: name });
        }
      }
    },
    stop(): void {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
