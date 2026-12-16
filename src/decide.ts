import type { Policy } from "./policy.js";

// The refund desk's decisions, as plain code. No model decides money.
// Amounts are computed in cents to avoid rounding errors.

export interface KitPart {
  partId: string;
  name: string;
  listPrice: number;
}

export interface OrderLine {
  lineId: string;
  name: string;
  pricePaid: number; // what the customer paid for this line, tax included
  finalSale: boolean;
  alreadyRefunded: number;
  kitParts?: KitPart[]; // present when the line is a kit
}

export interface OrderFacts {
  orderId: string;
  customerEmail: string;
  isGift: boolean;
  deliveredOn: string; // YYYY-MM-DD
  shippingFee: number;
  openDispute: boolean;
  lines: OrderLine[];
}

export type ReturnReason = "changed_mind" | "wrong_item" | "damaged_on_arrival" | "defective" | "unknown";

// What the ticket says, as read from the customer's message (by keywords, not a model).
export interface TicketFacts {
  injuryOrSafety: boolean;
  legalThreat: boolean;
  reason: ReturnReason;
  used: boolean; // the customer says the item was used or worn
  missingParts: boolean;
  wants: "refund" | "credit" | "exchange" | "unspecified";
  // Which lines (and, for kits, which parts) are being returned. Empty = every line.
  returning: { lineId: string; partIds?: string[] }[];
}

export type Decision =
  | { kind: "hand_to_person"; clauses: string[]; reason: string }
  | { kind: "ask_for_identification"; clauses: string[] }
  | { kind: "decline"; clauses: string[]; reason: string }
  | { kind: "refund"; amount: number; needsApproval: boolean; clauses: string[] }
  | { kind: "credit"; amount: number; needsApproval: boolean; clauses: string[] }
  | { kind: "exchange"; clauses: string[] }
  | { kind: "offer_credit_or_exchange"; creditAmount: number; needsApprovalIfCredit: boolean; clauses: string[] }
  | { kind: "replacement_first"; fallbackRefund: number; fallbackNeedsApproval: boolean; clauses: string[] };

const cents = (dollars: number) => Math.round(dollars * 100);
const dollars = (c: number) => Math.round(c) / 100;

// Whole days from delivery (day 0) to today, by calendar date in UTC.
export function dayNumber(deliveredOn: string, today: string): number {
  const d = Date.UTC(+deliveredOn.slice(0, 4), +deliveredOn.slice(5, 7) - 1, +deliveredOn.slice(8, 10));
  const t = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  return Math.round((t - d) / 86_400_000);
}

// The full-refund window for this order (the change order adds a holiday window).
export function refundWindowFor(order: OrderFacts, policy: Policy): number {
  const hw = policy.holidayWindow;
  if (!hw) return policy.refundWindowDays;
  const year = order.deliveredOn.slice(0, 4);
  const from = `${year}-${hw.deliveredFrom}`;
  const to = `${year}-${hw.deliveredTo}`;
  return order.deliveredOn >= from && order.deliveredOn <= to ? hw.refundWindowDays : policy.refundWindowDays;
}

// Cents for the returned items: kit parts by R12, minus R7, capped by R6.
function itemsValueCents(order: OrderFacts, ticket: TicketFacts, policy: Policy, clauses: Set<string>): number {
  const returning: TicketFacts["returning"] = ticket.returning.length > 0 ? ticket.returning : order.lines.map((l) => ({ lineId: l.lineId }));
  let total = 0;
  for (const r of returning) {
    const line = order.lines.find((l) => l.lineId === r.lineId);
    if (!line) continue;
    let value = cents(line.pricePaid);
    if (line.kitParts && r.partIds && r.partIds.length > 0 && r.partIds.length < line.kitParts.length) {
      // R12: part = kit price x part list price / sum of the kit's list prices
      const sumList = line.kitParts.reduce((s, p) => s + cents(p.listPrice), 0);
      value = line.kitParts
        .filter((p) => r.partIds!.includes(p.partId))
        .reduce((s, p) => s + Math.round((cents(line.pricePaid) * cents(p.listPrice)) / sumList), 0);
      clauses.add("R12");
    }
    if (ticket.missingParts) {
      value = Math.round(value * (1 - policy.incompleteDeductionPct / 100)); // R7
      clauses.add("R7");
    }
    const remaining = cents(line.pricePaid) - cents(line.alreadyRefunded); // R6
    if (value > remaining) {
      value = Math.max(0, remaining);
      clauses.add("R6");
    }
    total += value;
  }
  return total;
}

function ordered(clauses: Set<string>): string[] {
  return [...clauses].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

export function decide(args: {
  order: OrderFacts | null; // null when no order matched the ticket
  ticket: TicketFacts;
  returnsLast90Days: number;
  today: string; // YYYY-MM-DD, from virtual time
  policy: Policy;
}): Decision {
  const { order, ticket, returnsLast90Days, today, policy } = args;

  // R11: safety and legal threats go to a person before anything else.
  if (ticket.injuryOrSafety) return { kind: "hand_to_person", clauses: ["R11"], reason: "injury or safety incident" };
  if (ticket.legalThreat) return { kind: "hand_to_person", clauses: ["R11"], reason: "legal threat" };

  // R9: no order number and no matching email: ask, and do nothing else.
  if (!order) return { kind: "ask_for_identification", clauses: ["R9"] };

  // R11: open payment dispute, or too many recent returns.
  if (order.openDispute) return { kind: "hand_to_person", clauses: ["R11"], reason: "open payment dispute" };
  if (returnsLast90Days > policy.maxReturnsIn90Days) {
    return { kind: "hand_to_person", clauses: ["R11"], reason: `${returnsLast90Days} returns in the last 90 days` };
  }

  const day = dayNumber(order.deliveredOn, today);
  const isOurError = ["wrong_item", "damaged_on_arrival", "defective"].includes(ticket.reason);
  const isDefect = ticket.reason === "defective" || ticket.reason === "damaged_on_arrival";
  const clauses = new Set<string>();
  const returningLines = (ticket.returning.length > 0 ? ticket.returning.map((r) => r.lineId) : order.lines.map((l) => l.lineId))
    .map((id) => order.lines.find((l) => l.lineId === id))
    .filter((l): l is OrderLine => !!l);

  // R3: defects (and damage on arrival) are covered for a year, worn or not.
  if (isDefect) {
    if (day > policy.defectCoverDays) return { kind: "decline", clauses: ["R3"], reason: "defect cover has ended" };
    clauses.add("R3").add("R5");
    const items = itemsValueCents(order, { ...ticket, missingParts: false }, policy, clauses);
    const fallback = items + cents(order.shippingFee); // R5: our error refunds shipping, label free
    return {
      kind: "replacement_first",
      fallbackRefund: dollars(fallback),
      fallbackNeedsApproval: fallback > cents(policy.approvalLimit),
      clauses: ordered(clauses),
    };
  }

  // R4: final sale cannot be returned unless defective.
  if (returningLines.some((l) => l.finalSale)) return { kind: "decline", clauses: ["R4"], reason: "final sale" };

  // R1/R2 need unused items in original condition.
  if (ticket.used) return { kind: "decline", clauses: ["R1", "R2"], reason: "item was used" };

  const window = refundWindowFor(order, policy);
  if (day > policy.lateWindowEndDay) return { kind: "decline", clauses: ["R2"], reason: `day ${day} is past day ${policy.lateWindowEndDay}` };

  clauses.add("R5");
  let amount = itemsValueCents(order, ticket, policy, clauses);
  if (isOurError) amount += cents(order.shippingFee); // R5: wrong item: shipping refunded, label free
  else amount -= cents(policy.labelFee); // R5: label fee once per return
  amount = Math.max(0, amount);
  const overLimit = (c: number) => c > cents(policy.approvalLimit); // R10: above, not equal

  if (day > window) {
    // R2: late return: store credit (plus any bonus, after the label fee) or an exchange.
    clauses.add("R2");
    const credit = Math.round(amount * (1 + policy.lateCreditBonusPct / 100));
    if (order.isGift) {
      clauses.add("R8");
      return { kind: "credit", amount: dollars(credit), needsApproval: overLimit(credit), clauses: ordered(clauses) };
    }
    return {
      kind: "offer_credit_or_exchange",
      creditAmount: dollars(credit),
      needsApprovalIfCredit: overLimit(credit),
      clauses: ordered(clauses),
    };
  }

  // Inside the full-refund window.
  if (order.isGift) {
    clauses.add("R8"); // gift recipients get store credit only
    return { kind: "credit", amount: dollars(amount), needsApproval: overLimit(amount), clauses: ordered(clauses) };
  }
  clauses.add("R1");
  if (ticket.wants === "exchange") return { kind: "exchange", clauses: ordered(clauses) };
  if (ticket.wants === "credit") {
    return { kind: "credit", amount: dollars(amount), needsApproval: overLimit(amount), clauses: ordered(clauses) };
  }
  if (overLimit(amount)) clauses.add("R10");
  return { kind: "refund", amount: dollars(amount), needsApproval: overLimit(amount), clauses: ordered(clauses) };
}
