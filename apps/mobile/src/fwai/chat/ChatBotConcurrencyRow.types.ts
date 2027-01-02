export interface ChatBotConcurrencyRowProps {
  readonly value: number;
  readonly disabled: boolean;
  readonly onChange: (count: number) => void;
}
