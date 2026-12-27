/** One saved question and answer of a conversation, as the core returns it. */
export type SavedTurn={seq:number;question:string;reply:string;refs:{plans?:string[];task?:string;outcome?:string};at:string};
