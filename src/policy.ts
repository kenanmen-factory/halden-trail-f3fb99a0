// Halden Trail returns policy as data. The builder fills these values from the mold
// (what the client's people said). Version 1 values are the brief's defaults.

export interface Policy {
  version: string;
  refundWindowDays: number; // R1: full refund up to and including this day (day 0 = delivery)
  holidayWindow: null | {
    // change order: orders delivered in this range get a longer full-refund window
    deliveredFrom: string; // "MM-DD", inclusive, in the order's delivery year
    deliveredTo: string; // "MM-DD", inclusive
    refundWindowDays: number;
  };
  lateWindowEndDay: number; // R2: credit or exchange up to and including this day
  lateCreditBonusPct: number; // change order: bonus on late-return credit, after the label fee
  defectCoverDays: number; // R3: defect cover from delivery
  labelFee: number; // R5: deducted once per return unless Halden Trail's error
  incompleteDeductionPct: number; // R7: per item returned without parts
  approvalLimit: number; // R10: a single refund or credit ABOVE this waits for approval
  maxReturnsIn90Days: number; // R11: more than this many returns in 90 days -> person
  approvalChannel: string;
  signature: string;
}

export const POLICY_V1: Policy = {
  version: "policy-v1",
  refundWindowDays: 30,
  holidayWindow: null,
  lateWindowEndDay: 60,
  lateCreditBonusPct: 0,
  defectCoverDays: 365,
  labelFee: 8,
  incompleteDeductionPct: 15,
  approvalLimit: 250,
  maxReturnsIn90Days: 3,
  approvalChannel: "#refund-approvals",
  signature: "Halden Trail Support",
};
