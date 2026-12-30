import type MarkdownIt from 'markdown-it';

export interface Selection { model: string; effort: string }
export interface ChatBoot {
  scope: string;
  mini: boolean;
  tz: string;
  options: { models: Record<string, string>; efforts: Record<string, string>; defaults: Selection };
}
export type ReportState = 'done' | 'incomplete' | 'unreported' | 'unknown';
export type Proposal = { id: string; result?: 'Applied' | 'Dismissed'; resourceId?: number; error?: string; pendingWrite?: boolean; claim?: string } & (
  | { kind: 'daily_task'; title: string; optional: boolean; starts_on?: string | null; deadline_minutes?: number | null }
  | { kind: 'report'; title: string; day: string; state: ReportState; expected_state: ReportState }
  | { kind: 'reserve'; title: string; series_id: number; starts_at: string; ends_at: string }
  | { kind: 'weight'; day: string; lbs: number }
  | { kind: 'wake'; day: string; time: string }
  | { kind: 'star_create'; title: string; notes?: string | null; remind_at?: string | null; reference?: string | null }
  | { kind: 'star_rename'; star_id: number; title: string; new_title: string }
  | { kind: 'star_note'; star_id: number; title: string; notes: string }
  | { kind: 'star_resolve'; star_id: number; title: string; done: boolean; expected_resolved_at?: string | null }
  | { kind: 'star_reminder'; star_id: number; title: string; at: string | null }
  | { kind: 'star_link'; before_id?: number | null; before_ref?: string | null; before_title: string; after_id?: number | null; after_ref?: string | null; after_title: string; linked: boolean }
  | { kind: 'task_edit'; series_id: number; title: string; from_day?: string | null;
      changes: { title?: string; optional?: boolean; deadline_minutes?: number | null } }
  | { kind: 'task_stop'; series_id: number; title: string; last_day: string }
  | { kind: 'task_resume'; series_id: number; title: string }
  | { kind: 'star_move'; star_id: number; title: string; x: number; y: number }
  | { kind: 'star_remove'; star_id: number; title: string }
  | { kind: 'task_order'; titles: string[] }
  | { kind: 'completion_time'; record_id: number; title: string; day: string; at: string }
  | { kind: 'starter_task'; key: 'wake-up' | 'walk' | 'read' | 'stretch' }
  | { kind: 'task_lifecycle'; series_id: number; title: string; operation: 'bin' | 'restore' | 'delete' }
  | { kind: 'calendar_create'; title: string; notes: string; starts_at: string; ends_at: string; all_day: boolean;
      destination?: { connection_id: string; calendar_id: string; label: string } | null }
  | ({ kind: 'calendar_edit'; changes: { title?: string; notes?: string; starts_at?: string; ends_at?: string; all_day?: boolean } } & CalendarTarget)
  | ({ kind: 'calendar_remove' } & CalendarTarget)
  | { kind: 'metric_note_create'; metric: string; note: string; start_day: string; end_day: string }
  | { kind: 'metric_note_edit' | 'metric_note_remove'; metric: string; note: string; start_day: string; end_day: string; annotation_id: string; version: string }
  | { kind: 'planning_edit'; series_id: number; title: string; expected_version: string; changes: Partial<PlanningRule> }
);

interface CalendarTarget {
  event_id: string; title: string; day: string; version: string;
  source?: string | null; calendar_label?: string | null; has_guests?: boolean;
}
export interface PlanningRule {
  enabled: boolean;
  duration_minutes: number;
  duration_seconds?: number | null;
  earliest: number;
  latest: number;
  weather: 'any' | 'dry' | 'sunny';
  daylight_only: boolean;
  min_temperature_c: number;
  max_temperature_c: number;
  max_rain_percent: number;
  max_wind_kph: number;
  buffer_minutes: number;
  icon?: string | null;
  rain_preference?: 'dry_only' | 'light' | 'jacket' | null;
  preferred_start?: number | null;
  preferred_end?: number | null;
  indoor_fallback?: boolean | null;
  scheduling_note?: string | null;
}
type Constraints = Pick<PlanningRule, 'earliest' | 'latest' | 'weather' | 'daylight_only' | 'rain_preference'
  | 'preferred_start' | 'preferred_end' | 'indoor_fallback' | 'scheduling_note'
  | 'min_temperature_c' | 'max_temperature_c' | 'max_rain_percent' | 'max_wind_kph' | 'buffer_minutes'>;
export interface PlanQuery {
  task: string;
  all_tasks?: boolean | null;
  tasks?: string[] | null;
  replacement_event_id?: string | null;
  replacement_day?: string | null;
  days: number;
  duration_seconds?: number | null;
  start?: string | null;
  outdoor?: boolean;
  outdoor_only?: boolean;
  temporary?: boolean;
  location?: string | null;
  constraints?: { [Key in keyof Constraints]?: Constraints[Key] | null } | null;
}
export interface RuleDraft {
  seriesId: number;
  title: string;
  rule: PlanningRule;
  changed: boolean;
  enabling: boolean;
  summary: string[];
  updatedAt?: string | null;
}
export interface Slot {
  rainOption?: 'light' | 'jacket' | null;
  indoor?: boolean;
  day: string;
  start: number;
  end: number;
  rain: number | null;
  taskTitle: string;
  taskSeriesId: number;
  replacement?: CalendarTarget;
}
export interface SavedSlot extends Slot { id: string; saved?: boolean }
export interface PlanResult {
  indoor?: Slot;
  text?: string;
  slots: Slot[];
  draft?: RuleDraft;
  alreadySaved: string[];
  provisional?: boolean;
  href?: '/tasks' | '/calendar';
}
export interface Plan extends Omit<PlanResult, 'text' | 'slots' | 'alreadySaved' | 'indoor'> {
  indoor?: SavedSlot;
  query: PlanQuery;
  slots: SavedSlot[];
  rulesSaved?: boolean;
}
export type ToolStatus = 'running' | 'done' | 'failed';
export type Activity = { id?: string; type: 'summary'; text: string }
  | { id?: string; type: 'tool'; label: string; status: ToolStatus };
export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  actions?: Proposal[];
  plan?: Plan;
  route?: Selection;
  activity?: Activity[];
}
export interface Thread {
  id: string;
  title: string;
  titleGenerated?: boolean;
  updated: number;
  messages: Message[];
}
export interface ChatReply {
  text: string;
  actions?: Proposal[];
  plan?: PlanQuery;
  route?: Selection;
  calendar_changed?: boolean;
}
export type StreamUpdate = { type: 'text'; delta: string } | { type: 'reset' }
  | { type: 'summary'; id: string; delta?: string; text?: string }
  | { type: 'tool'; id: string; label: string; status: ToolStatus };
export type StreamEvent = StreamUpdate | { type: 'done'; reply: ChatReply } | { type: 'error'; message: string };
export interface LiveReply {
  id: string;
  content: string;
  activity: Activity[];
  finishing: boolean;
}
export interface SpeechState { id: string; playing: boolean }

declare global {
  interface Window {
    StellarSync?: { subscribe: (domains: string[], refresh: () => Promise<boolean>, background?: boolean) => () => void };
    markdownit?: typeof MarkdownIt;
    webkitAudioContext?: typeof AudioContext;
    stellarRecordsChanged?: () => void;
    stellarPageActive?: () => boolean;
    stellarChatSessions?: Map<string, import('./session').ChatSession>;
  }
}
