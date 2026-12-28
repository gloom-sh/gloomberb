export interface WizardStep {
  key: string;
  label: string;
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
  type?: "text" | "password" | "info" | "select" | "number" | "textarea";
  /** For `type: "number"`, lets the user enter negative values. */
  allowNegative?: boolean;
  /** Translation context for fixed option labels. The underlying option values and labels stay literal. */
  optionLabelContext?: string;
  options?: Array<{ label: string; value: string }>;
  /** Shown only while the earlier answer holds the value; with several, while every one does. */
  dependsOn?: { key: string; value: string } | ReadonlyArray<{ key: string; value: string }>;
  /** Later wizard values to clear when this selection changes from its default. */
  clearOnChange?: string[];
  body?: string[];
}
