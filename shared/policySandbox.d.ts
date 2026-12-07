export type PolicyRuleId =
  | 'deny_ivi_motor_write'
  | 'deny_ivi_brake_write'
  | 'shm_handle_pid_scope'
  | 'sched_sporadic_budget'
  | 'watchdog_35ms';

export interface PolicyRule {
  id: PolicyRuleId;
  label: string;
  axis: 'Privilege' | 'Spatial' | 'Temporal' | 'Fault';
  kind: 'secpol' | 'c11';
  file: string;
  fault: string;
  summary: string;
}

export interface PolicyDiffRow {
  kind: 'add' | 'del' | 'ctx' | 'sep';
  text: string;
}

export interface PolicyOutcome {
  id: PolicyRuleId;
  label: string;
  attack: string;
  secureResult: string;
  result: string;
  vehicle: string;
  severity: 'ok' | 'warn' | 'crit';
}

export interface PolicyOverrides {
  iviMotorWrite: boolean;
  iviBrakeWrite: boolean;
  shmPidScoped: boolean;
  sporadicBudget: boolean;
  watchdog35ms: boolean;
}

export interface PolicyEvaluation {
  state: Record<PolicyRuleId, boolean>;
  weakened: PolicyRuleId[];
  secpolBefore: string[];
  secpolAfter: string[];
  secpolDiff: PolicyDiffRow[];
  c11Diff: PolicyDiffRow[];
  outcomes: PolicyOutcome[];
  ffiAxes: Array<{ axis: string; status: 'DEFENDED' | 'DEGRADED' | 'VIOLATED'; evidence: string }>;
  verdict: { label: string; tone: 'ok' | 'warn' | 'crit' };
  vehicleOutcome: { label: string; detail: string; tone: 'ok' | 'warn' | 'crit' };
  simulation: PolicySimulation;
  experimentFaults: string[];
  overrides: PolicyOverrides;
}

export declare const BASELINE_SAFE_STOP_M: number;
export declare const POLICY_RULES: PolicyRule[];
export function defaultPolicyState(): Record<PolicyRuleId, boolean>;
export function evaluatePolicy(state?: Partial<Record<PolicyRuleId, boolean>>): PolicyEvaluation;

export interface PolicyLaneTelemetry {
  collided: boolean;
  stopMarginM: number;
  stopSpeedMps: number;
  impactSpeedMps: number;
  peakSpeedMps: number;
  startSpeedMps: number;
  ticks: number;
}

export interface PolicySimulation extends PolicyLaneTelemetry {
  mono: PolicyLaneTelemetry;
}

export interface PolicyActuation {
  brakePct: number;
  torqueNm: number;
  watchdogTripped: boolean;
  blinded: boolean;
  iviTorque: boolean;
  iviBrake: boolean;
  aebActive: boolean;
}

export function plannerCruiseTorque(speedMps: number): number;
export function policyActuation(ctx: {
  threat: boolean;
  pipelineFresh: boolean;
  speedMps: number;
  faults: Set<string> | string[];
  overrides: PolicyOverrides | null;
}): PolicyActuation;
export function simulatePolicyOutcome(overrides: PolicyOverrides, faults: string[]): PolicySimulation;
