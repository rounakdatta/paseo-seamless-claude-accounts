// Format only at the edge. Avoid implying that a small positive balance is empty.
export function balanceAmount(amount: number, unit: string, language: string) {
  const usd = unit === "usd";
  const formatter = new Intl.NumberFormat(language, {
    minimumFractionDigits: usd ? 2 : 0,
    maximumFractionDigits: 2,
  });
  const small = amount > 0 && amount < 0.01;
  return (
    (small ? "<" : "") +
    (usd ? "$" : "") +
    formatter.format(small ? 0.01 : amount) +
    (usd || unit === "credits" ? "" : " " + unit)
  );
}
