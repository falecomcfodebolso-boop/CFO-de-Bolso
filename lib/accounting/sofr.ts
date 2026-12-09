/**
 * Busca a última taxa SOFR (Secured Overnight Financing Rate) publicada pelo NY Fed — usada como
 * índice de referência dos títulos de taxa flutuante (ex.: CLN Glencore, CLN JP Morgan, ambos
 * SOFR + spread). Fonte: API pública do Federal Reserve Bank of New York (sem autenticação).
 *
 * Deliberadamente conservador: valida o formato da resposta e a faixa da taxa antes de devolver
 * qualquer valor — um erro de parsing ou uma mudança no formato da API do NY Fed nunca deve acabar
 * gravando um número qualquer na taxa de referência dos papéis (isso distorceria o cálculo de
 * juros acruados). Qualquer coisa fora do esperado joga SofrError em vez de adivinhar.
 */

const SOFR_URL = "https://markets.newyorkfed.org/api/rates/secured/sofr/last/1.json";

// SOFR historicamente ficou entre ~0% (2020-2021) e ~5,5% (2023-2024) — fora dessa faixa é sinal
// de erro de parsing (ex.: campo errado, resposta em outro formato) e não de uma taxa real.
const SOFR_MIN = 0;
const SOFR_MAX = 0.15;

export class SofrError extends Error {}

export type ResultadoSofr = {
  /** Taxa como fração decimal (ex.: 0.039 para 3,90%), no mesmo formato de `ativos.taxa_referencia_atual`. */
  taxa: number;
  /** Data de referência da taxa, como vem da API do NY Fed (ex.: "2026-12-05"). */
  dataEfetiva: string;
};

/** Busca e valida a última SOFR publicada. Lança SofrError (mensagem em português, pronta pra UI) em qualquer formato inesperado. */
export async function buscarUltimaSofr(): Promise<ResultadoSofr> {
  let resp: Response;
  try {
    resp = await fetch(SOFR_URL, { cache: "no-store" });
  } catch (e) {
    throw new SofrError(`Não consegui conectar à API de taxas do NY Fed: ${(e as Error).message}`);
  }
  if (!resp.ok) {
    throw new SofrError(`A API de taxas do NY Fed respondeu com erro (HTTP ${resp.status}).`);
  }

  let json: unknown;
  try {
    json = await resp.json();
  } catch {
    throw new SofrError("A resposta da API do NY Fed não veio em JSON válido.");
  }

  const item = (json as { refRates?: unknown[] } | null)?.refRates?.[0] as
    | { percentRate?: unknown; effectiveDate?: unknown }
    | undefined;
  const percentRate = item?.percentRate;
  const dataEfetiva = item?.effectiveDate;

  if (typeof percentRate !== "number" || typeof dataEfetiva !== "string" || !dataEfetiva) {
    throw new SofrError(
      "Formato inesperado na resposta da API do NY Fed (campo da taxa ou da data não encontrado) — nada foi atualizado."
    );
  }

  const taxa = percentRate / 100;
  if (!(taxa >= SOFR_MIN && taxa <= SOFR_MAX)) {
    throw new SofrError(
      `Taxa SOFR recebida (${percentRate}%) fora da faixa esperada (0% a 15%) — por segurança, nada foi atualizado.`
    );
  }

  return { taxa, dataEfetiva };
}
