export const idsPoints: Record<string, number>;
export const idsKindNames: Record<string, string>;
export const idsSourceNames: Record<string, string>;
export const idsRouteNames: Record<string, string>;
export type IdsWindow = {
  score: number; event_count: number; signals: Record<string, number>;
  sources: Record<string, number>; routes: Record<string, number>; rule_ids: number[];
  window_started: string; window_ends_at: string; last_scored_at: string | null;
};
export function idsWindow(events: {kind:string;source:string;route:string;count:number;rule_ids?:number[];observed_at?:string;created_at?:string}[],now:number,seconds:number): IdsWindow;
export function idsIncidentState(row:{status:string;reviewed_at?:string|null},window:IdsWindow,threshold:number): string;
