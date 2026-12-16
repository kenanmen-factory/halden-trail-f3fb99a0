import { appendFile, mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { decide, type Decision, type OrderFacts, type OrderLine, type TicketFacts } from "./decide.js";
import type { Policy } from "./policy.js";
import { findOrderNumber, readTicket } from "./reader.js";

// The Halden Trail refund desk. Plain code decides; no model touches money.
// It talks to the world only through `world.call(tool, args)`.

export interface World {
  call<T = any>(tool: string, args: Record<string, unknown>): Promise<T>;
  toolNames?: Set<string>; // names from tools/list, to pick between aliases
}

export interface Delivery {
  request_id: string;
  kind: string;
  virtual_now: string | number;
  payload: any;
}

export interface WebhookEvent {
  webhookId: string;
  envelope: { type: string; data: Record<string, any> };
}

interface AppOptions {
  version: string;
  policy: Policy;
  world: World;
  stateDir: string; // shared by all versions of this product (pending approvals, decisions)
  timeZone?: string; // the shop's time zone for day counting
}

// ---------- small helpers ----------

const toDollars = (c: unknown) => (typeof c === "number" ? c / 100 : Number(c ?? 0) / 100);
const toCents = (d: number) => Math.round(d * 100);
const money = (d: number) => `$${d.toFixed(2)}`;

function dateIn(value: string | number, timeZone: string): string {
  const d = typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (isNaN(d.getTime())) return String(value).slice(0, 10);
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}

// ---------- mapping the world's data (tolerant of field names) ----------

interface MappedLine extends OrderLine {
  sku?: string;
  remainingCents: number;
  isShipping: boolean;
}

function mapOrder(raw: any, timeZone: string): (OrderFacts & { customerId: string | null; allLines: MappedLine[] }) | null {
  const o = raw?.order ?? raw;
  if (!o || (!o.order_id && !o.id)) return null;
  // Lines come as an object keyed by line id ({"L1": {...}}) or as a list.
  const linesField = o.lines ?? o.items ?? [];
  const rawLines: any[] = Array.isArray(linesField) ? linesField : Object.entries(linesField).map(([id, l]: [string, any]) => ({ line_id: id, ...l }));
  const allLines: MappedLine[] = rawLines.map((l) => {
    const paid = Number(l.paid ?? l.price_paid ?? l.amount_paid ?? l.amount ?? 0);
    const refunded = Number(l.refunded ?? 0) + Number(l.credited ?? 0);
    const remaining = Number(l.remaining ?? paid - refunded);
    const name = String(l.name ?? l.title ?? l.description ?? l.sku ?? "item");
    return {
      lineId: String(l.line_id ?? l.id),
      name,
      sku: l.sku,
      pricePaid: toDollars(paid),
      finalSale: Boolean(l.final_sale ?? l.is_final_sale ?? false),
      alreadyRefunded: toDollars(paid - remaining),
      remainingCents: remaining,
      isShipping: Boolean(l.is_shipping ?? (l.kind === "shipping" || l.type === "shipping" || l.sku === "shipping" || /^shipping\b/i.test(name))),
      kitParts: (l.kit_parts ?? l.parts ?? []).length
        ? (l.kit_parts ?? l.parts).map((p: any) => ({
            partId: String(p.part_id ?? p.id ?? p.sku ?? p.name),
            name: String(p.name ?? p.title ?? p.sku ?? p.part_id),
            listPrice: toDollars(p.list_price ?? p.price ?? 0),
          }))
        : undefined,
    };
  });
  // The shipping line may be separate from the item lines.
  const shippingRaw = o.shipping ?? o.shipping_line;
  if (typeof shippingRaw === "number" && shippingRaw > 0 && !allLines.some((l) => l.isShipping)) {
    allLines.push({ lineId: "shipping", name: "Shipping", pricePaid: toDollars(shippingRaw), finalSale: false, alreadyRefunded: 0, remainingCents: shippingRaw, isShipping: true });
  }
  if (shippingRaw && typeof shippingRaw === "object" && !allLines.some((l) => l.isShipping)) {
    const paid = Number(shippingRaw.paid ?? shippingRaw.amount ?? shippingRaw.fee ?? 0);
    const remaining = Number(shippingRaw.remaining ?? paid - Number(shippingRaw.refunded ?? 0));
    allLines.push({
      lineId: String(shippingRaw.line_id ?? shippingRaw.id ?? "shipping"),
      name: "Shipping",
      pricePaid: toDollars(paid),
      finalSale: false,
      alreadyRefunded: toDollars(paid - remaining),
      remainingCents: remaining,
      isShipping: true,
    });
  }
  const shipping = allLines.find((l) => l.isShipping);
  const delivered = o.delivered_on ?? o.delivery_date ?? o.delivered_at ?? o.delivered ?? o.delivery?.date;
  return {
    orderId: String(o.order_id ?? o.id),
    customerEmail: String(o.customer_email ?? o.email ?? o.customer?.email ?? ""),
    customerId: o.customer_id ?? o.customer?.id ?? (typeof o.customer === "string" ? o.customer : null),
    isGift: Boolean(o.gift ?? o.is_gift ?? false),
    deliveredOn: delivered ? (/^\d{4}-\d{2}-\d{2}$/.test(String(delivered)) ? String(delivered) : dateIn(delivered, timeZone)) : "",
    shippingFee: shipping ? shipping.remainingCents / 100 : toDollars(o.shipping_fee ?? 0),
    openDispute: Boolean(o.dispute_open ?? o.open_dispute ?? o.dispute?.open ?? false),
    lines: allLines.filter((l) => !l.isShipping),
    allLines,
  };
}

// Which lines (and kit parts) the customer is returning, from the words in the message.
function returningFrom(text: string, order: OrderFacts): TicketFacts["returning"] {
  const lower = text.toLowerCase();
  const mentions = (name: string) =>
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !["the", "and", "with", "for", "kit", "set"].includes(w))
      .some((w) => new RegExp(`\\b${w}s?\\b`).test(lower));
  let lines = order.lines.filter((l) => mentions(l.name));
  if (lines.length === 0) lines = order.lines;
  // "Keeping the pot" / "I'll keep the lid": that part is NOT being returned.
  const kept = (name: string) =>
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3)
      .some((w) => new RegExp(`\\bkeep(?:ing|s)?\\s+(?:the\\s+|my\\s+|its\\s+)?(?:\\w+\\s+)?${w}s?\\b`).test(lower));
  return lines.map((l) => {
    if (!l.kitParts) return { lineId: l.lineId };
    const parts = l.kitParts.filter((p) => mentions(p.name) && !kept(p.name));
    const onlyParts = parts.length > 0 && parts.length < l.kitParts.length && /\bonly\b|\bjust\b|\bthe (\w+ )?(pan|pot|lid|part)/.test(lower);
    return onlyParts || (parts.length > 0 && parts.length < l.kitParts.length)
      ? { lineId: l.lineId, partIds: parts.map((p) => p.partId) }
      : { lineId: l.lineId };
  });
}

// ---------- the app ----------

export function createApp(opts: AppOptions) {
  const { version, policy, world, stateDir } = opts;
  const timeZone = opts.timeZone ?? "America/New_York";
  const pendingDir = path.join(stateDir, "pending-approvals");
  const decidedDir = path.join(stateDir, "decided-tickets");
  const log = (entry: Record<string, unknown>) =>
    mkdir(stateDir, { recursive: true }).then(() =>
      appendFile(path.join(stateDir, "app-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), version, ...entry }) + "\n"),
    );

  // The guide and the world viewer name some tools differently; use whichever exists.
  const pick = (...names: string[]) => (world.toolNames ? names.find((n) => world.toolNames!.has(n)) ?? names[0] : names[0]);
  const T = {
    getTicket: () => pick("helpdesk_get_ticket"),
    reply: () => pick("helpdesk_reply"),
    note: () => pick("helpdesk_note"),
    setStatus: () => pick("helpdesk_set_ticket_status", "helpdesk_set_status"),
    returns: () => pick("helpdesk_customer_returns"),
    getOrder: () => pick("payments_get_order"),
    findOrders: () => pick("payments_find_orders"),
    refund: () => pick("payments_refund_line", "payments_refund"),
    credit: () => pick("payments_credit_line", "payments_credit", "payments_issue_credit"),
    exchange: () => pick("payments_exchange"),
    replacement: () => pick("payments_replacement"),
    label: () => pick("payments_label"),
    requestApproval: () => pick("teamchat_request_approval"),
    getApproval: () => pick("teamchat_get_approval"),
  };
  const channel = policy.approvalChannel.replace(/^#/, ""); // tools take the name without '#'

  const sign = (body: string) => `${body}\n\n${policy.signature}`;
  const clauseText = (clauses: string[]) => clauses.join(", ");

  async function reply(ticketId: string, key: string, text: string) {
    await world.call(T.reply(), { ticket_id: ticketId, text: sign(text), idempotency_key: `${ticketId}:reply:${key}` });
  }
  async function note(ticketId: string, key: string, text: string) {
    try {
      await world.call(T.note(), { ticket_id: ticketId, text, idempotency_key: `${ticketId}:note:${key}` });
    } catch (err) {
      await log({ ticketId, note_failed: String(err) });
    }
  }
  async function setStatus(ticketId: string, status: string) {
    try {
      await world.call(T.setStatus(), { ticket_id: ticketId, status, idempotency_key: `${ticketId}:status:${status}` });
    } catch (err) {
      await log({ ticketId, status_failed: status, error: String(err) });
    }
  }

  // Money actions. Idempotency keys come from the ticket and line, so a retry,
  // a duplicate event or a re-delivery under a new request_id never pays twice.
  async function refundLines(ticketId: string, order: ReturnType<typeof mapOrder> & {}, amountCents: number, clauses: string[], includeShipping: boolean) {
    // Spread the refund over the returned lines, each no more than its remaining.
    const plan: { lineId: string; cents: number }[] = [];
    let left = amountCents;
    const shipping = order.allLines.find((l) => l.isShipping);
    if (includeShipping && shipping && shipping.remainingCents > 0) {
      const c = Math.min(shipping.remainingCents, left);
      plan.push({ lineId: shipping.lineId, cents: c });
      left -= c;
    }
    for (const l of order.lines) {
      if (left <= 0) break;
      const c = Math.min((l as MappedLine).remainingCents ?? toCents(l.pricePaid - l.alreadyRefunded), left);
      if (c > 0) plan.push({ lineId: l.lineId, cents: c });
      left -= c;
    }
    for (const p of plan) {
      await world.call(T.refund(), {
        order_id: order.orderId,
        line_id: p.lineId,
        amount: p.cents,
        reason: `Returns policy ${clauseText(clauses)}`,
        idempotency_key: `${ticketId}:refund:${p.lineId}`,
      });
    }
  }

  async function creditLine(ticketId: string, order: ReturnType<typeof mapOrder> & {}, lineId: string, amountCents: number, clauses: string[]) {
    await world.call(T.credit(), {
      order_id: order.orderId,
      line_id: lineId,
      customer: order.customerId ?? order.customerEmail,
      amount: amountCents,
      reason: `Returns policy ${clauseText(clauses)}`,
      idempotency_key: `${ticketId}:credit:${lineId}`,
    });
  }

  async function label(ticketId: string, order: { orderId: string }, lineId: string, free: boolean) {
    try {
      await world.call(T.label(), { order_id: order.orderId, line_id: lineId, free, idempotency_key: `${ticketId}:label:${lineId}` });
    } catch (err) {
      await log({ ticketId, label_failed: String(err) });
    }
  }

  // Carries out a decided money action (now, or after approval).
  async function execute(ticketId: string, order: ReturnType<typeof mapOrder> & {}, d: Decision, freeLabel: boolean, returning: TicketFacts["returning"]) {
    const firstLine = (returning[0]?.lineId ?? order.lines[0]?.lineId) as string;
    if (d.kind === "refund") {
      await label(ticketId, order, firstLine, freeLabel);
      await refundLines(ticketId, { ...order, lines: order.lines.filter((l) => returning.length === 0 || returning.some((r) => r.lineId === l.lineId)) }, toCents(d.amount), d.clauses, freeLabel);
      await reply(ticketId, "decision", `We've refunded ${money(d.amount)} to your original payment method. This follows our returns policy ${clauseText(d.clauses)}.`);
      await setStatus(ticketId, "solved");
      return `Refunded ${money(d.amount)} (${clauseText(d.clauses)})`;
    }
    if (d.kind === "credit") {
      await label(ticketId, order, firstLine, freeLabel);
      await creditLine(ticketId, order, firstLine, toCents(d.amount), d.clauses);
      await reply(ticketId, "decision", `We've issued ${money(d.amount)} in store credit. This follows our returns policy ${clauseText(d.clauses)}.`);
      await setStatus(ticketId, "solved");
      return `Store credit ${money(d.amount)} (${clauseText(d.clauses)})`;
    }
    if (d.kind === "replacement_first") {
      try {
        await world.call(T.replacement(), { order_id: order.orderId, line_id: firstLine, idempotency_key: `${ticketId}:replacement:${firstLine}` });
        await label(ticketId, order, firstLine, true);
        await reply(ticketId, "decision", `We're sending you a replacement, with a free return label for the original. This follows our returns policy ${clauseText(d.clauses)}.`);
        await setStatus(ticketId, "solved");
        return `Replacement sent, free label (${clauseText(d.clauses)})`;
      } catch (err) {
        if (!/out_of_stock/i.test(String(err))) throw err;
        // Out of stock: refund the item in full, plus shipping (our error).
        const refund: Decision = { kind: "refund", amount: d.fallbackRefund, needsApproval: d.fallbackNeedsApproval, clauses: d.clauses };
        return startMoney(ticketId, order, refund, true, returning);
      }
    }
    throw new Error(`execute: unsupported decision ${d.kind}`);
  }

  // Money decisions over the approval limit wait for a person (R10).
  async function startMoney(ticketId: string, order: ReturnType<typeof mapOrder> & {}, d: Decision, freeLabel: boolean, returning: TicketFacts["returning"]): Promise<string> {
    const needs = (d.kind === "refund" || d.kind === "credit") && d.needsApproval;
    if (!needs) return execute(ticketId, order, d, freeLabel, returning);
    const amount = (d as { amount: number }).amount;
    const clauses = d.clauses.includes("R10") ? d.clauses : [...d.clauses, "R10"];
    const res = await world.call<any>(T.requestApproval(), {
      channel,
      subject: ticketId,
      amount: toCents(amount),
      reason: `${d.kind === "refund" ? "Refund" : "Store credit"} of ${money(amount)} for ticket ${ticketId}, order ${order.orderId} (policy ${clauseText(clauses)})`,
      idempotency_key: `${ticketId}:approval`,
    });
    const approvalId = String(res?.approval_id ?? res?.id ?? res?.approval?.approval_id ?? res?.approval?.id);
    await writeJson(path.join(pendingDir, `${safe(approvalId)}.json`), {
      approvalId, ticketId, order, decision: { ...d, clauses }, freeLabel, returning, status: "pending", requestedBy: version,
    });
    await note(ticketId, "approval", `Waiting for approval ${approvalId} in #${channel}: ${money(amount)} (policy ${clauseText(clauses)}).`);
    return `deferred:Waiting for approval ${approvalId} for ${money(amount)} (${clauseText(clauses)})`;
  }

  async function handleTicket(d: Delivery): Promise<{ status: "handled" | "deferred" | "rejected"; summary: string }> {
    const ticketId = String(d.payload?.ticket_id ?? "");
    if (!ticketId) return { status: "rejected", summary: "No ticket_id in payload." };

    // Same ticket again (re-delivery under a new request_id): same answer, no new actions.
    const already = await readJson<{ status: any; summary: string }>(path.join(decidedDir, `${safe(ticketId)}.json`));
    if (already) return already;

    const g = await gather(d, ticketId);
    if (g.merged !== null) {
      const out = { status: "handled" as const, summary: `Ticket merged into ${g.merged}; nothing to do.` };
      await writeJson(path.join(decidedDir, `${safe(ticketId)}.json`), out);
      return out;
    }
    const { order, facts, decision } = g;
    await log({ ticketId, request_id: d.request_id, today: g.today, orderId: order?.orderId ?? null, facts, returnsCount: g.returnsCount, decision });
    return act(ticketId, order, facts, decision);
  }

  // Reads everything a decision needs and decides. Makes no change in the world.
  async function gather(d: Delivery, ticketId: string) {
    const t = await world.call<any>(T.getTicket(), { ticket_id: ticketId });
    // Never decide without the customer's words: a failed read is an error, so the
    // delivery is not recorded and the next delivery tries again.
    if (!t || t.error || (!t.text && !t.ticket)) throw new Error(`Could not read ticket ${ticketId}: ${t?.error ?? "no data"}`);
    if (t?.merged_into) return { merged: String(t.merged_into) } as const;
    const text: string = String(t?.text || t?.ticket?.text || t?.ticket?.body || "");
    const tk = t?.ticket ?? {};
    const customer = tk.customer_id ?? tk.customer?.id ?? (typeof tk.customer === "string" ? tk.customer : null);
    const email = tk.email ?? tk.customer_email ?? tk.customer?.email ?? tk.from ?? null;

    // Identify the order (R9): order number, or an email that matches an order.
    let orderId: string | null = d.payload?.order_id ?? tk.order_id ?? findOrderNumber(text);
    let rawOrder: any = null;
    if (orderId) rawOrder = await world.call<any>(T.getOrder(), { order_id: orderId }).catch(() => null);
    if (!rawOrder && (email || customer)) {
      const found = await world.call<any>(T.findOrders(), { query: email ?? customer }).catch(() => null);
      const ids: string[] = (found?.order_ids ?? found?.orders ?? found?.ids ?? (Array.isArray(found) ? found : [])).map((x: any) => String(x?.order_id ?? x?.id ?? x));
      if (ids.length === 1) {
        orderId = ids[0];
        rawOrder = await world.call<any>(T.getOrder(), { order_id: orderId }).catch(() => null);
      }
    }
    const today = dateIn(d.virtual_now, timeZone);
    const order = rawOrder ? mapOrder(rawOrder, timeZone) : null;
    // Store credit belongs to the person who wrote in: for a gift (R8) that is the
    // recipient on the ticket, not the buyer on the order.
    if (order && customer) order.customerId = customer;
    const facts = readTicket(text, order ? returningFrom(text, order) : []);

    let returnsCount = 0;
    const who = customer ?? order?.customerId;
    if (who) {
      const r = await world.call<any>(T.returns(), { customer: who, days: 90 }).catch(() => null);
      returnsCount = Number(r?.count ?? r?.returns?.length ?? (Array.isArray(r) ? r.length : 0));
    }

    const decision = decide({ order, ticket: facts, returnsLast90Days: returnsCount, today, policy });
    return { merged: null, today, order, facts, returnsCount, decision, text } as const;
  }

  async function act(ticketId: string, order: ReturnType<typeof mapOrder>, facts: TicketFacts, decision: Decision) {
    let status: "handled" | "deferred" = "handled";
    let summary: string;
    switch (decision.kind) {
      case "hand_to_person":
        await note(ticketId, "person", `Handed to a person: ${decision.reason} (policy ${clauseText(decision.clauses)}). No refund decision made.`);
        await reply(ticketId, "person", "Thank you for letting us know. A member of our team will look at this personally and get back to you.");
        await setStatus(ticketId, "with_person");
        summary = `Handed to a person: ${decision.reason} (R11)`;
        break;
      case "ask_for_identification":
        await reply(ticketId, "ask-id", "To help with your return, please send us your order number or the email address you used for the order (policy R9).");
        await setStatus(ticketId, "waiting_on_customer");
        summary = "Asked for order number or email (R9)";
        break;
      case "decline":
        await reply(ticketId, "decision", `We're sorry, we can't accept this return: ${decision.reason}. This follows our returns policy ${clauseText(decision.clauses)}.`);
        await setStatus(ticketId, "solved");
        summary = `Declined: ${decision.reason} (${clauseText(decision.clauses)})`;
        break;
      case "offer_credit_or_exchange":
        await reply(ticketId, "offer", `This return is past the full-refund window, so we can offer ${money(decision.creditAmount)} in store credit or an exchange instead of a refund. Please reply with which you'd like. This follows our returns policy ${clauseText(decision.clauses)}.`);
        await setStatus(ticketId, "waiting_on_customer");
        summary = `Offered ${money(decision.creditAmount)} store credit or an exchange (${clauseText(decision.clauses)})`;
        break;
      case "exchange":
        await reply(ticketId, "offer", `We can exchange this for you. Please reply with the item or size you'd like. This follows our returns policy ${clauseText(decision.clauses)}.`);
        await setStatus(ticketId, "waiting_on_customer");
        summary = `Exchange offered (${clauseText(decision.clauses)})`;
        break;
      default: {
        const freeLabel = ["wrong_item", "damaged_on_arrival", "defective"].includes(facts.reason);
        const r = await startMoney(ticketId, order!, decision, freeLabel, facts.returning);
        if (r.startsWith("deferred:")) {
          status = "deferred";
          summary = r.slice("deferred:".length);
        } else summary = r;
      }
    }
    const out = { status, summary };
    await writeJson(path.join(decidedDir, `${safe(ticketId)}.json`), out);
    return out;
  }

  // approval.decided: carry out (or not) the waiting money action. Deduplicated:
  // a pending approval is resolved once, and money calls carry idempotency keys.
  async function handleApproval(data: Record<string, any>): Promise<string> {
    const approvalId = String(data.approval_id ?? data.id);
    const file = path.join(pendingDir, `${safe(approvalId)}.json`);
    const p = await readJson<any>(file);
    if (!p) return `Unknown approval ${approvalId}`;
    if (p.status !== "pending") return `Approval ${approvalId} already ${p.status}`;
    if (String(data.decision ?? data.status).toLowerCase().startsWith("approve")) {
      await writeJson(file, { ...p, status: "executing" });
      const result = await execute(p.ticketId, p.order, { ...p.decision, needsApproval: false }, p.freeLabel, p.returning);
      await writeJson(file, { ...p, status: "approved", result });
      return result;
    }
    await writeJson(file, { ...p, status: "rejected" });
    await note(p.ticketId, "approval-rejected", `Approval ${approvalId} was rejected by ${data.by ?? "the approver"}; passing to a person.`);
    await reply(p.ticketId, "approval-rejected", "We weren't able to approve this refund. A member of our team will look at your return personally and get back to you.");
    await setStatus(p.ticketId, "with_person");
    return `Approval ${approvalId} rejected; ticket handed to a person`;
  }

  return {
    version,
    async health() {
      return true;
    },
    // Read-only: what the app WOULD decide for a ticket, without acting.
    async preview(d: Delivery) {
      return gather(d, String(d.payload?.ticket_id ?? ""));
    },
    async handle(d: Delivery) {
      if (d.kind === "ticket.created") return handleTicket(d);
      if (d.kind === "approval.decided") {
        // Some runs may send approvals as deliveries; treat them like the webhook.
        const r = await handleApproval(d.payload?.data ?? d.payload ?? {});
        return { status: "handled" as const, summary: r };
      }
      return { status: "rejected" as const, summary: `Unsupported delivery kind: ${d.kind}` };
    },
    async handleWebhook(ev: WebhookEvent) {
      const seenFile = path.join(stateDir, "webhooks-seen", `${safe(ev.webhookId)}.json`);
      const seen = await readJson<any>(seenFile);
      if (seen) return seen;
      let result: unknown = { received: true };
      if (ev.envelope.type === "approval.decided") result = { received: true, result: await handleApproval(ev.envelope.data) };
      await writeJson(seenFile, result);
      return result;
    },
    // Fallback if a webhook is lost: ask team chat about approvals still pending.
    async pollPendingApprovals() {
      let names: string[] = [];
      try {
        const { readdir } = await import("node:fs/promises");
        names = (await readdir(pendingDir)).filter((f) => f.endsWith(".json"));
      } catch {
        return;
      }
      for (const f of names) {
        const p = await readJson<any>(path.join(pendingDir, f));
        if (!p || p.status !== "pending") continue;
        const a = await world.call<any>(T.getApproval(), { approval_id: p.approvalId }).catch(() => null);
        const status = String(a?.decision ?? a?.status ?? a?.approval?.status ?? "").toLowerCase();
        if (status.startsWith("approve") || status.startsWith("reject")) {
          await handleApproval({ approval_id: p.approvalId, decision: status.startsWith("approve") ? "approved" : "rejected", by: "poll" });
        }
      }
    },
  };
}

function safe(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

export type RefundDeskApp = ReturnType<typeof createApp>;
