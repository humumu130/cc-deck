// W2-2（DEV-89）lint-derived-colors.mjs 的 TS 声明（tests/test-derived-colors.ts 消费）
export interface LintFinding {
  line: number;
  selector: string;
  prop: string;
  literal: string;
  family: string;
  hasTwin: boolean;
  sig: string;
}
export declare const BASELINE: string[];
export declare function lintCss(css: string, hues: { token: string; h: number }[]): LintFinding[];
export declare function semanticHues(tokensCss: string): { token: string; h: number }[];
export declare function runLint(): { findings: LintFinding[]; violations: LintFinding[]; staleBaseline: string[] };
