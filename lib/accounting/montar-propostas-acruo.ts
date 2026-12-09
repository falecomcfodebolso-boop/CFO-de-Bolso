import type { SupabaseClient } from "@supabase/supabase-js";
import { getSaldosPorContaAteData } from "@/lib/accounting/queries";
import { calcularAcruoInterno, type AtivoAcruo } from "@/lib/accounting/acruo";
import {
  parseExtratoAcruoDePdf,
  parseValoresMercadoDePdf,
  ParseAcruoError,
  type EntradaAcruoExtrato,
} from "@/lib/accounting/parse-extrato-acruo";

export type PropostaApuracao = {
  nomeGrupo: string;
  contaAcruoCode: string;
  contaReceitaCode: string;
  dataBase: string;
  valorReportadoBanco: number;
  saldoContabilAntes: number;
  acruoCalculadoInterno: number | null;
  diferenca: number;
  itens: EntradaAcruoExtrato[];
};

export type PropostaMarcacao = {
  ativoId: string;
  nomeAtivo: string;
  isin: string;
  contaAtivoCode: string;
  contaGanhoPerdaCode: string;
  dataBase: string;
  valorReportadoMercado: number;
  saldoContabilAntes: number;
  diferenca: number;
};

export type ResultadoPropostasAcruo = {
  error?: string;
  dataBase?: string | null;
  formato?: "itau" | "pershing";
  propostas?: PropostaApuracao[];
  naoReconhecidas?: EntradaAcruoExtrato[];
  propostasMercado?: PropostaMarcacao[];
};

type AtivoComIsin = AtivoAcruo & { id: string; isin: string | null };

/**
 * Ativo cujo ISIN (ou um dos ISINs, separados por vírgula) bate com o da linha do extrato.
 *
 * O mesmo papel às vezes é mantido em mais de um custodiante (ex.: Petrobrás jan/31 no Itaú e
 * na XP/Bradesco — mesmo ISIN, duas posições/contas diferentes). Quando mais de um Ativo
 * cadastrado compartilha o ISIN, desempata pelo formato do extrato (quem está reportando): um
 * extrato Pershing só pode estar descrevendo a posição do grupo "XP/Bradesco", e um extrato
 * Itaú nunca descreve esse grupo. Sem esse desempate, o juro acruado de um custodiante podia
 * cair silenciosamente na conta do outro (reconhecido com sucesso, mas no grupo errado).
 */
function encontrarPorIsin(
  entrada: EntradaAcruoExtrato,
  ativos: AtivoComIsin[],
  formato: "itau" | "pershing"
): AtivoComIsin | null {
  if (!entrada.isin) return null;
  const candidatos = ativos.filter((a) =>
    (a.isin ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes(entrada.isin as string)
  );
  if (candidatos.length === 0) return null;
  // O filtro de custodiante vale SEMPRE, mesmo com um único candidato: se o papel só está
  // cadastrado no outro custodiante (ex.: Petrobrás jan/31 cadastrado só no grupo XP/Bradesco
  // e aparecendo no extrato do Itaú), a posição deste extrato simplesmente não está na
  // Carteira — devolve null para a linha cair em "não reconhecidas" em vez de propor o juro
  // acruado do Itaú dentro do grupo da XP/Bradesco.
  const doCustodianteCerto = candidatos.filter((a) =>
    formato === "pershing" ? a.grupo_acruo_nome === "XP/Bradesco" : a.grupo_acruo_nome !== "XP/Bradesco"
  );
  return doCustodianteCerto[0] ?? null;
}

/**
 * Normaliza pra comparação de nome: maiúsculas, sem acento, sem espaço/pontuação — assim
 * "CLN ARC Mittal" (cadastro) bate com "CLN ARCMITTAL 5.7 RN6437 05.01.28" (extrato), que
 * junta "ARC" e "MITTAL" sem espaço.
 */
function normalizarNomeAtivoAcruo(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * Remove um sufixo final "(Custodiante)" usado no cadastro s\u00f3 para desambiguar a mesma posi\u00e7\u00e3o
 * entre dois custodiantes (ex.: "Embraer 5.98 11.02.35 (Ita\u00fa)", "iShares CSPX (XP/Bradesco)").
 * Esse sufixo nunca aparece no texto do extrato, ent\u00e3o deix\u00e1-lo entrar na compara\u00e7\u00e3o de nome
 * quebra o `includes()` abaixo e faz a linha cair silenciosamente em "n\u00e3o reconhecidas" \u2014 foi
 * o que aconteceu com o Embraer em nov/2026 (ver migra\u00e7\u00e3o/ajuste retroativo correspondente).
 */
function removerSufixoCustodiante(nome: string): string {
  return nome.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

/**
 * Fallback quando o extrato não traz ISIN (ex.: discount notes, alguns floaters) — casa pelo
 * nome (normalizado, ver acima). Quando mais de um Ativo cadastrado bate como substring do nome
 * do extrato (ex.: "CLN HSBC" e "HSBC" cadastrados separadamente, e o extrato traz "CLN HSBC
 * 5.45 RN6400 05.01.28", que contém os dois), fica com o nome mais específico (mais longo depois
 * de normalizado) em vez de desistir só porque há mais de um candidato — só desiste se ainda
 * houver empate depois disso.
 */
function encontrarPorNome(
  entrada: EntradaAcruoExtrato,
  ativos: AtivoComIsin[],
  formato: "itau" | "pershing"
): AtivoComIsin | null {
  const nomeEntrada = normalizarNomeAtivoAcruo(entrada.nome);
  const candidatos = ativos
    .filter((a) => (formato === "pershing" ? a.grupo_acruo_nome === "XP/Bradesco" : a.grupo_acruo_nome !== "XP/Bradesco"))
    .filter((a) => nomeEntrada.includes(normalizarNomeAtivoAcruo(removerSufixoCustodiante(a.nome))));
  if (candidatos.length === 0) return null;
  if (candidatos.length === 1) return candidatos[0];
  const maiorTamanho = Math.max(...candidatos.map((a) => normalizarNomeAtivoAcruo(removerSufixoCustodiante(a.nome)).length));
  const maisEspecificos = candidatos.filter(
    (a) => normalizarNomeAtivoAcruo(removerSufixoCustodiante(a.nome)).length === maiorTamanho
  );
  return maisEspecificos.length === 1 ? maisEspecificos[0] : null;
}

/**
 * Lê um PDF de Statement (Itaú Private Bank ou Bradesco Bank/Pershing) e monta
 * as propostas de apuração de acruamento (por grupo) e de marcação a mercado
 * (por fundo), casando cada papel com os Ativos já cadastrados. Extraído para
 * cá porque é usado tanto pela tela dedicada (Ajustes → Importar de PDF)
 * quanto pela importação unificada (Importar → um único PDF alimenta tudo).
 */
export async function montarPropostasAcruoEMercado(
  supabase: SupabaseClient,
  orgId: string,
  buffer: ArrayBuffer
): Promise<ResultadoPropostasAcruo> {
  let parseado;
  try {
    parseado = await parseExtratoAcruoDePdf(buffer);
  } catch (e) {
    if (e instanceof ParseAcruoError) return { error: e.message };
    return { error: `Não consegui ler o arquivo: ${(e as Error).message}` };
  }

  const dataBase = parseado.dataBase;
  if (!dataBase) {
    return {
      error:
        "Não consegui identificar a data-base do extrato (procurei por \"Market Value as of ...\"). " +
        "Registre essa apuração manualmente pelo formulário \"Nova apuração\".",
    };
  }

  const { data: ativosData, error: ativosError } = await supabase
    .from("ativos")
    .select(
      "id, isin, nome, valor_face, taxa_cupom, categoria_acruo, tipo_taxa, spread_taxa, taxa_referencia_atual, indice_referencia, data_pagamento_anterior, data_inicio_acruo, pendente_custodiante, conta_acruo_code, conta_receita_code, grupo_acruo_nome"
    )
    .eq("org_id", orgId)
    .not("grupo_acruo_nome", "is", null);
  if (ativosError) return { error: ativosError.message };
  const ativos = (ativosData ?? []) as AtivoComIsin[];

  const naoReconhecidas: EntradaAcruoExtrato[] = [];
  const porGrupo = new Map<
    string,
    { contaAcruo: string; contaReceita: string; soma: number; itens: EntradaAcruoExtrato[] }
  >();

  for (const entrada of parseado.entradas) {
    const ativo = encontrarPorIsin(entrada, ativos, parseado.formato) ?? encontrarPorNome(entrada, ativos, parseado.formato);
    if (!ativo || !ativo.grupo_acruo_nome || !ativo.conta_acruo_code || !ativo.conta_receita_code) {
      naoReconhecidas.push(entrada);
      continue;
    }
    if (!porGrupo.has(ativo.grupo_acruo_nome)) {
      porGrupo.set(ativo.grupo_acruo_nome, {
        contaAcruo: ativo.conta_acruo_code,
        contaReceita: ativo.conta_receita_code,
        soma: 0,
        itens: [],
      });
    }
    const g = porGrupo.get(ativo.grupo_acruo_nome)!;
    g.soma = Math.round((g.soma + entrada.accruedInterest) * 100) / 100;
    g.itens.push(entrada);
  }

  const saldos = await getSaldosPorContaAteData(supabase, orgId, dataBase);
  function somarSaldo(codigos: string): number {
    return codigos
      .split(",")
      .map((c) => c.trim())
      .reduce((acc, c) => acc + Number(saldos.find((s) => s.conta_code === c)?.saldo ?? 0), 0);
  }

  const propostas: PropostaApuracao[] = [];
  for (const [nomeGrupo, g] of porGrupo.entries()) {
    const ativosGrupo = ativos.filter((a) => a.grupo_acruo_nome === nomeGrupo);
    let acruoCalculadoInterno: number | null = null;
    let soma = 0;
    let algumCalculavel = false;
    for (const a of ativosGrupo) {
      if (a.pendente_custodiante) continue;
      const r = calcularAcruoInterno(a, dataBase);
      if (r.valor != null) {
        soma += r.valor;
        algumCalculavel = true;
      }
    }
    if (algumCalculavel) acruoCalculadoInterno = Math.round(soma * 100) / 100;

    const saldoContabilAntes = somarSaldo(g.contaAcruo);
    const diferenca = Math.round((g.soma - saldoContabilAntes) * 100) / 100;

    propostas.push({
      nomeGrupo,
      contaAcruoCode: g.contaAcruo,
      contaReceitaCode: g.contaReceita,
      dataBase,
      valorReportadoBanco: g.soma,
      saldoContabilAntes,
      acruoCalculadoInterno,
      diferenca,
      itens: g.itens,
    });
  }

  propostas.sort((a, b) => a.nomeGrupo.localeCompare(b.nomeGrupo));

  // Fundos de renda variável (categoria 'mercado') — o mesmo Statement traz o valor de
  // mercado deles em outras seções do PDF (Alternatives/Equities/High Yield sem cupom).
  const { data: ativosMercadoData, error: ativosMercadoError } = await supabase
    .from("ativos")
    .select("id, nome, isin, conta_code, conta_ganho_perda_mercado_code, custodiante")
    .eq("org_id", orgId)
    .eq("categoria_acruo", "mercado");
  if (ativosMercadoError) return { error: ativosMercadoError.message };

  // Mesmo ISIN pode estar nos dois custodiantes (ex.: ETF CSPX no Itaú e no Bradesco): o valor
  // de mercado de um extrato só vale para a posição DAQUELE custodiante.
  const doCustodiante = (custodiante: string | null) => {
    const ehBradesco = /bradesco|xp|pershing/i.test(custodiante ?? "");
    return parseado.formato === "pershing" ? ehBradesco : !ehBradesco;
  };
  const ativosMercado = (ativosMercadoData ?? []).filter(
    (a) => a.isin && a.conta_code && a.conta_ganho_perda_mercado_code && doCustodiante(a.custodiante)
  );

  let propostasMercado: PropostaMarcacao[] = [];
  if (ativosMercado.length > 0) {
    const isins = ativosMercado.map((a) => a.isin as string);
    const valoresMercado = await parseValoresMercadoDePdf(buffer, isins);

    propostasMercado = ativosMercado
      .map((a) => {
        const entrada = valoresMercado.entradas.find((e) => e.isin === a.isin);
        if (!entrada) return null;
        const saldoContabilAntes = Number(saldos.find((s) => s.conta_code === a.conta_code)?.saldo ?? 0);
        const diferenca = Math.round((entrada.valorMercado - saldoContabilAntes) * 100) / 100;
        return {
          ativoId: a.id,
          nomeAtivo: a.nome,
          isin: a.isin as string,
          contaAtivoCode: a.conta_code as string,
          contaGanhoPerdaCode: a.conta_ganho_perda_mercado_code as string,
          dataBase,
          valorReportadoMercado: entrada.valorMercado,
          saldoContabilAntes,
          diferenca,
        };
      })
      .filter((p): p is PropostaMarcacao => p != null);
  }

  return { dataBase, formato: parseado.formato, propostas, naoReconhecidas, propostasMercado };
}
