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
  isGenericTrace: boolean;
  discovery: TraceTopologyDiscovery;
  quickPrompts?: Array<{ label: string; filter: string; packetNo: number; detail: string }>;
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
    iviSched: number;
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
  report?: TraceForensicsReport,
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

export interface DiscoveredProcess {
  name: string;
  pids: number[];
  events: number;
  share: number;
  prioMin: number | null;
  prioMax: number | null;
  uids: number[];
  ipcOut: number;
  ipcIn: number;
  peers: number;
}

export interface DiscoveredEdge {
  src: string;
  dst: string;
  count: number;
  errors: number;
  kinds: Record<string, number>;
  share: number;
}

export interface DiscoveredSignalBurst {
  startUs: number;
  endUs: number;
  count: number;
  firstPacketNo: number;
  signals: Record<string, number>;
  targets: string[];
}

export interface DiscoveredStarvation {
  name: string;
  samples: number;
  readyPacketNo: number;
  runningPacketNo: number;
  maxReadyWaitUs: number;
  p95ReadyWaitUs: number;
  avgReadyWaitUs: number;
  risk: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface TraceTopologyDiscovery {
  schemaVersion: string;
  isGenericTrace: boolean;
  packetCount: number;
  durationUs: number;
  processCount: number;
  processes: DiscoveredProcess[];
  edgeCount: number;
  hotEdges: DiscoveredEdge[];
  priorityBands: Array<{ prio: number; processes: string[]; events: number }>;
  unrecordedPriorityCount: number;
  fastModePriorityCount: number;
  signalBursts: DiscoveredSignalBurst[];
  faultCounts: Record<string, number>;
  starvation: DiscoveredStarvation[];
  insights: string[];
}

export function discoverTraceTopology(
  packets: Array<Record<string, unknown>>,
  opts?: { burstGapUs?: number; maxEdges?: number; maxProcesses?: number },
): TraceTopologyDiscovery;
