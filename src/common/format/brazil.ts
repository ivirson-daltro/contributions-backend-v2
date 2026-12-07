// Máscaras brasileiras para exibição em documentos (PDF e planilha). Os valores são gravados só com números.

const digitsOf = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "");

/** CNPJ 00.000.000/0000-00; valor que não tem 14 dígitos sai como foi gravado */
export function formatCnpj(value: string | null | undefined): string {
  const digits = digitsOf(value);
  if (digits.length !== 14) return value ?? "";
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
}

/** Telefone (00) 0000-0000 ou (00) 0 0000-0000, igual à máscara das telas */
export function formatPhone(value: string | null | undefined): string {
  const digits = digitsOf(value);
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits[2]} ${digits.slice(3, 7)}-${digits.slice(7)}`;
  return value ?? "";
}

/** CEP 00000-000 */
export function formatZipCode(value: string | null | undefined): string {
  const digits = digitsOf(value);
  return digits.length === 8 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : value ?? "";
}

export interface AddressParts {
  address_zip_code?: string | null;
  address_street?: string | null;
  address_number?: string | null;
  address_complement?: string | null;
  address_neighborhood?: string | null;
  address_city?: string | null;
  address_state?: string | null;
}

/** Endereço numa linha: Rua, número (S/N), complemento, bairro, Cidade–UF, CEP: 00000-000 */
export function formatAddressLine(parts: AddressParts): string {
  const street = parts.address_street?.trim();
  const place = [parts.address_city?.trim(), parts.address_state?.trim()].filter(Boolean).join("–");
  return [
    street,
    street ? parts.address_number?.trim() || "S/N" : parts.address_number?.trim(),
    parts.address_complement?.trim(),
    parts.address_neighborhood?.trim(),
    place,
    parts.address_zip_code ? `CEP: ${formatZipCode(parts.address_zip_code)}` : null,
  ].filter(Boolean).join(", ");
}
