declare module '*chat-planner.js?v=3' {
  export function planTask(
    query: import('./types').PlanQuery,
    timeZone: string,
    checking?: import('./types').SavedSlot[],
  ): Promise<import('./types').PlanResult>;
}
