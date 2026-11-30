// W2-2（DEV-89）audit-light-contrast.mjs 的 TS 声明（tests/test-lightcal.ts 消费）
export interface AuditRow {
  fg: string;
  bg: string;
  tier: "body" | "aux" | "line";
  where: string;
  ratio: number | null;
  pass: boolean;
}
export declare const THRESHOLD: { body: number; aux: number; line: null };
export declare function runAudit(): AuditRow[];
export declare function coverageGaps(): string[];
export declare function contrast(fgExpr: string, bgExpr: string): number | null;
