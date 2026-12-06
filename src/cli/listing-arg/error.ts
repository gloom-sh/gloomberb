export interface ListingChoice {
  key: string;
  name: string | null;
}

export class ListingArgError extends Error {
  constructor(
    message: string,
    readonly details?: string,
    readonly choices?: readonly ListingChoice[],
  ) {
    super(message);
    this.name = "ListingArgError";
  }
}
