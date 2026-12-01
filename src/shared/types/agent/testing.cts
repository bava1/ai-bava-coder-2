/** Test run results and diagnostics. */
export interface NodeTestDiagnostic {
  command: string;
  status: TestRunResult['status'] | 'no tests found';
  counts?: { total: number; passed: number; failed: number };
  error?: string;
  location?: string;
  testName?: string;
  expected?: string;
  actual?: string;
  stack?: string;
  stdout: string;
  stderr: string;
}

export interface TestRunResult {
  status: 'passed' | 'failed' | 'timeout' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  diagnostic?: NodeTestDiagnostic;
}
