export interface CausalCitation {
  packetNo: number;
  citation: string;
  tick: number;
  tSec: number;
  proto: string;
  severity: string;
  errCode: string;
}

export interface CausalStep extends CausalCitation {
  axis: string;
  title: string;
  detail: string;
}

export interface FfiAxisSummary {
  axis: string;
  status: string;
  tone: string;
  evidence: string;
}

export interface RemediationPatch {
  id: string;
  title: string;
  language: string;
  snippet: string;
}

export interface TraceForensicsReport {
  schemaVersion: string;
  confidence: string;
  sourceLabel: string;
  verdict: string;
  counts: {
    total: number;
    eperm: number;
    shmDenied: number;
    signals: number;
    respawns: number;
    sporadic: number;
    watchdogs: number;
    torqueCuts: number;
    monoCrit: number;
  };
  ffiAxes: FfiAxisSummary[];
  causalChain: CausalStep[];
  remediationPatches: RemediationPatch[];
}

export interface NlFilterTranslation {
  filter: string;
  valid: boolean;
  explanation: string;
  matchedCount: number;
}

export interface CopilotAnswerResult {
  provider: string;
  answer: string;
  suggestedFilter: string;
  filterExplanation: string;
  matchedCount: number;
  citedPackets: CausalCitation[];
  report: TraceForensicsReport;
  byokError?: string;
}

export function analyzeQnxTrace(
  packets: Array<Record<string, unknown>>,
  meta?: { sourceLabel?: string; scenario?: string },
): TraceForensicsReport;

export function compileNaturalLanguageToFilter(
  query: string,
  packets?: Array<Record<string, unknown>>,
): NlFilterTranslation;

export function answerDeterministicQuestion(
  question: string,
  packets: Array<Record<string, unknown>>,
  meta?: { sourceLabel?: string; scenario?: string },
): CopilotAnswerResult;

export function askByokCopilot(params: {
  endpoint?: string;
  apiKey?: string;
  model?: string;
  question: string;
  packets: Array<Record<string, unknown>>;
  meta?: { sourceLabel?: string; scenario?: string };
}): Promise<CopilotAnswerResult>;
