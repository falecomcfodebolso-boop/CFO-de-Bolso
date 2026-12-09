"use server";

import { requireOrgContext, canWrite } from "@/lib/org";
import { revalidatePath } from "next/cache";
import {
  montarPropostasAcruoEMercado,
  type PropostaApuracao,
  type PropostaMarcacao,
} from "@/lib/accounting/montar-propostas-acruo";
import type { EntradaAcruoExtrato } from "@/lib/accounting/parse-extrato-acruo";

export type { PropostaApuracao, PropostaMarcacao };

export type ParseAcruoState = {
  error?: string;
  dataBase?: string;
  formato?: "itau" | "pershing";
  propostas?: PropostaApuracao[];
  naoReconhecidas?: EntradaAcruoExtrato[];
  propostasMercado?: PropostaMarcacao[];
} | null;

export async function parseExtratoAcruoPdfAction(
  _prev: ParseAcruoState,
  formData: FormData
): Promise<ParseAcruoState> {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) {
    return { error: "Seu papel (viewer) não permite importar apurações." };
  }

  const file = formData.get("arquivo") as File | null;
  if (!file || file.size === 0) return { error: "Escolha um arquivo PDF para importar." };
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    return { error: "Por enquanto só é possível importar a partir de um arquivo PDF." };
  }

  const buffer = await file.arrayBuffer();
  const resultado = await montarPropostasAcruoEMercado(supabase, currentOrgId, buffer);
  if (resultado.error) return { error: resultado.error };

  return {
    dataBase: resultado.dataBase ?? undefined,
    formato: resultado.formato,
    propostas: resultado.propostas,
    naoReconhecidas: resultado.naoReconhecidas,
    propostasMercado: resultado.propostasMercado,
  };
}

/**
 * Registra as propostas de apuração de acruamento lidas do PDF — usada tanto aqui quanto pela
 * importação unificada. Reenviar o MESMO extrato (ex.: subiu, apagou o lote em Importar e subiu
 * de novo) não pode empilhar uma proposta pendente nova a cada vez para o mesmo grupo/data-base:
 * em vez de inserir sempre, atualiza a proposta pendente já existente (mesmo grupo + data-base) e
 * só pula silenciosamente quando aquele período já tem um lançamento gerado — nesse caso reenviar
 * o extrato não deve reabrir nem duplicar uma apuração que já foi aprovada e lançada no Diário.
 */
export async function confirmarApuracoesAction(
  propostas: PropostaApuracao[],
  fonte: string
): Promise<{ error?: string; registradas?: number; jaLancadas?: number }> {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) {
    return { error: "Seu papel (viewer) não permite registrar apurações." };
  }
  if (propostas.length === 0) return { error: "Selecione ao menos um grupo para registrar." };

  const datasBase = [...new Set(propostas.map((p) => p.dataBase))];
  const { data: existentes, error: existentesError } = await supabase
    .from("ajustes_acruo")
    .select("id, nome_grupo, data_base, lancamento_id")
    .eq("org_id", currentOrgId)
    .in("data_base", datasBase);
  if (existentesError) return { error: existentesError.message };
  const porChave = new Map((existentes ?? []).map((e) => [`${e.nome_grupo}__${e.data_base}`, e]));

  let registradas = 0;
  let jaLancadas = 0;
  for (const p of propostas) {
    const existente = porChave.get(`${p.nomeGrupo}__${p.dataBase}`);
    if (existente?.lancamento_id) {
      jaLancadas++;
      continue;
    }

    const payload = {
      org_id: currentOrgId,
      ativo_id: null,
      conta_acruo_code: p.contaAcruoCode,
      conta_receita_code: p.contaReceitaCode,
      nome_grupo: p.nomeGrupo,
      data_base: p.dataBase,
      data_base_anterior: null,
      valor_reportado_banco: p.valorReportadoBanco,
      saldo_contabil_antes: p.saldoContabilAntes,
      acruo_calculado_interno: p.acruoCalculadoInterno,
      diferenca: p.diferenca,
      fonte,
      observacoes: "Sugerido automaticamente a partir da importação de PDF — revisar e lançar.",
    };

    const { error } = existente
      ? await supabase.from("ajustes_acruo").update(payload).eq("id", existente.id)
      : await supabase.from("ajustes_acruo").insert({ ...payload, lancamento_id: null });
    if (error) return { error: error.message };
    registradas++;
  }

  revalidatePath("/ajustes");
  return { registradas, jaLancadas: jaLancadas || undefined };
}

/** Mesma lógica de confirmarApuracoesAction (atualiza a pendente existente, pula a já lançada) — ver ali. */
export async function confirmarMarcacoesAction(
  propostas: PropostaMarcacao[],
  fonte: string
): Promise<{ error?: string; registradas?: number; jaLancadas?: number }> {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) {
    return { error: "Seu papel (viewer) não permite registrar apurações." };
  }
  if (propostas.length === 0) return { error: "Selecione ao menos um fundo para registrar." };

  const datasBase = [...new Set(propostas.map((p) => p.dataBase))];
  const { data: existentes, error: existentesError } = await supabase
    .from("ajustes_marcacao_mercado")
    .select("id, ativo_id, data_base, lancamento_id")
    .eq("org_id", currentOrgId)
    .in("data_base", datasBase);
  if (existentesError) return { error: existentesError.message };
  const porChave = new Map((existentes ?? []).map((e) => [`${e.ativo_id}__${e.data_base}`, e]));

  let registradas = 0;
  let jaLancadas = 0;
  for (const p of propostas) {
    const existente = porChave.get(`${p.ativoId}__${p.dataBase}`);
    if (existente?.lancamento_id) {
      jaLancadas++;
      continue;
    }

    const payload = {
      org_id: currentOrgId,
      ativo_id: p.ativoId,
      conta_ativo_code: p.contaAtivoCode,
      conta_ganho_perda_code: p.contaGanhoPerdaCode,
      nome_ativo: p.nomeAtivo,
      data_base: p.dataBase,
      valor_reportado_mercado: p.valorReportadoMercado,
      saldo_contabil_antes: p.saldoContabilAntes,
      diferenca: p.diferenca,
      fonte,
      observacoes: "Sugerido automaticamente a partir da importação de PDF — revisar e lançar.",
    };

    const { error } = existente
      ? await supabase.from("ajustes_marcacao_mercado").update(payload).eq("id", existente.id)
      : await supabase.from("ajustes_marcacao_mercado").insert({ ...payload, lancamento_id: null });
    if (error) return { error: error.message };
    registradas++;
  }

  revalidatePath("/ajustes");
  return { registradas, jaLancadas: jaLancadas || undefined };
}
