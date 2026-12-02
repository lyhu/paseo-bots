export type TranslateValues = Record<string, string | number | boolean>;
export type Translate = (source: string, values?: TranslateValues) => string;
