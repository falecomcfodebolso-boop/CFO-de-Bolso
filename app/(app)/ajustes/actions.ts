"use server";

import { requireOrgContext, canWrite } from "@/lib/org";
import { revalidatePath } from "next/cache";
import { getSaldosPorContaAteData } from "@/lib/accounting/queries";
import { calcularAcruoInterno, type AtivoAcruo } from "@/lib/accounting/acruo";
import { MESES_POR_PERIODO, addMeses, type PeriodicidadeCupom } from "@/lib/accounting/projecao-pagamentos";
import type { SupabaseClient } from "@supabase/supabase-js";

export type ActionState = { error?: string; aviso?: string } | null;

/** Primeiro código de uma lista separada por vírgula (usado nas linhas do lançamento). */
function primeiroCodigo(lista: string): string {
  return lista.split(",")[0].trim();
}

/** Soma o saldo contábil de uma lista de contas (separadas por vírgula, para pools compartilhados). */
function somarSaldo(saldos: { conta_code: string; saldo: number }[], codigos: string): number {
  const lista = codigos.split(",").map((c) => c.trim());
  return lista.reduce((acc, c) => acc + Number(saldos.find((s) => s.conta_code === c)?.saldo ?? 0), 0);
}

function revalidarTelasContabeis() {
  revalidatePath("/ajustes");
  revalidatePath("/diario");
  revalidatePath("/balancete");
  revalidatePath("/razoes");
  revalidatePath("/demonstracoes/dre");
  revalidatePath("/consolidado");
}

/**
 * Depois de confirmar uma apuração (Lançar no Diário, ou mesmo quando o valor do banco já bate e
 * nenhum lançamento é gerado), avança `data_pagamento_anterior` de cada Ativo do grupo para a
 * data de cupom mais recente que já tenha passado, de acordo com `periodicidade_cupom`.
 *
 * Sem isso, um Ativo registrado com a data de um cupom antigo ficava "congelado" ali pra sempre —
 * o cálculo interno (30/360) do mês seguinte continuava contando dias a partir do cupom errado,
 * superestimando o acruo (foi o que aconteceu com BB e Goldman Sachs: meio ano de atraso).
 * Só mexe em Ativos com `periodicidade_cupom` cadastrada — sem ela, não tem como saber quando o
 * próximo cupom ocorre, então a data fica como está (mesmo comportamento de antes).
 */
async function avancarDataPagamentoAnteriorAposAjuste(
  supabase: SupabaseClient,
  orgId: string,
  nomeGrupo: string,
  dataBase: string
) {
  const { data: ativosDoGrupo } = await supabase
    .from("ativos")
    .select("id, data_pagamento_anterior, periodicidade_cupom")
    .eq("org_id", orgId)
    .eq("grupo_acruo_nome", nomeGrupo)
    .not("periodicidade_cupom", "is", null)
    .not("data_pagamento_anterior", "is", null);

  for (const a of ativosDoGrupo ?? []) {
    const meses = MESES_POR_PERIODO[a.periodicidade_cupom as PeriodicidadeCupom];
    if (!meses) continue;
    let cursor = a.data_pagamento_anterior as string;
    let avancou = false;
    for (let guard = 0; guard < 60; guard++) {
      const proximo = addMeses(cursor, meses);
      if (proximo > dataBase) break;
      cursor = proximo;
      avancou = true;
    }
    if (avancou) {
      await supabase.from("ativos").update({ data_pagamento_anterior: cursor }).eq("id", a.id).eq("org_id", orgId);
    }
  }
}

/**
 * Registra a leitura do extrato/valuation statement de um grupo de acruo (valor informado pelo
 * banco/custodiante na data-base) e compara com o saldo já reconhecido na contabilidade (podendo
 * somar mais de uma conta, quando o grupo compartilha um pool de contas) — junto com o cálculo
 * interno papel a papel (30/360), quando o grupo tem Ativos cadastrados com o detalhamento
 * necessário, só para comparação/justificativa.
 *
 * Este passo só REGISTRA a apuração para revisão — não gera lançamento nenhum. O lançamento
 * contábil da diferença só é gerado depois, quando o responsável aprova os números e clica em
 * "Lançar no Diário" (ver lancarAjusteAction), evitando que um valor digitado errado ou uma
 * apuração ainda em conferência vire lançamento automaticamente.
 */
export async function registrarAjusteAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) {
    return { error: "Seu papel (viewer) não permite registrar ajustes." };
  }

  const contaAcruoCode = String(formData.get("conta_acruo_code") || "").trim();
  const contaReceitaCode = String(formData.get("conta_receita_code") || "").trim();
  const nomeGrupo = String(formData.get("nome_grupo") || "").trim();
  const dataBase = String(formData.get("data_base") || "").trim();
  const valorBancoRaw = String(formData.get("valor_reportado_banco") || "").trim();
  const fonte = String(formData.get("fonte") || "").trim() || null;
  const observacoes = String(formData.get("observacoes") || "").trim() || null;

  if (!contaAcruoCode || !contaReceitaCode || !nomeGrupo || !dataBase || !valorBancoRaw) {
    return {
      error: "Preencha conta de acruo, conta de receita, nome do grupo, data-base e valor informado pelo banco.",
    };
  }
  const valorBanco = parseFloat(valorBancoRaw.replace(",", "."));
  if (Number.isNaN(valorBanco)) return { error: "Valor informado pelo banco inválido." };

  // Saldo "como estava" na própria data-base do fechamento sendo registrado — não o
  // saldo ao vivo de hoje, que já pode incluir lançamentos de meses seguintes.
  const saldos = await getSaldosPorContaAteData(supabase, currentOrgId, dataBase);
  const saldoAtual = somarSaldo(saldos, contaAcruoCode);

  // Cálculo interno papel a papel: soma o acruo calculado de todos os Ativos cadastrados
  // neste grupo (grupo_acruo_nome), incluindo os de categoria "continuo" (ex. CLNs sem
  // cronograma, calculados desde a data de início da aplicação). Serve só de comparação —
  // o valor lançado continua sendo sempre o do extrato do banco.
  let acruoCalculadoInterno: number | null = null;
  const { data: ativosGrupo } = await supabase
    .from("ativos")
    .select(
      "id, nome, valor_face, taxa_cupom, categoria_acruo, tipo_taxa, spread_taxa, taxa_referencia_atual, indice_referencia, data_pagamento_anterior, data_inicio_acruo, pendente_custodiante, conta_acruo_code, conta_receita_code, grupo_acruo_nome"
    )
    .eq("org_id", currentOrgId)
    .eq("grupo_acruo_nome", nomeGrupo);

  if (ativosGrupo && ativosGrupo.length > 0) {
    let soma = 0;
    let algumCalculavel = false;
    for (const a of ativosGrupo as AtivoAcruo[]) {
      // Posições "pending receipt" no custodiante ainda não têm valor reportado pelo banco,
      // então não entram nesta soma — ela é comparada diretamente com valor_reportado_banco,
      // que por definição só reflete posições já confirmadas.
      if (a.pendente_custodiante) continue;
      const r = calcularAcruoInterno(a, dataBase);
      if (r.valor != null) {
        soma += r.valor;
        algumCalculavel = true;
      }
    }
    if (algumCalculavel) acruoCalculadoInterno = Math.round(soma * 100) / 100;
  }

  const diferenca = Math.round((valorBanco - saldoAtual) * 100) / 100;

  // Mesmo grupo + mesma data-base já registrado antes (ex.: clicou em "Registrar" duas vezes, ou
  // está corrigindo uma apuração que já existia): atualiza a pendente existente em vez de empilhar
  // outra linha; se aquele período já tem lançamento gerado, não mexe em nada — avisa e para aqui.
  const { data: existente, error: existenteError } = await supabase
    .from("ajustes_acruo")
    .select("id, lancamento_id")
    .eq("org_id", currentOrgId)
    .eq("nome_grupo", nomeGrupo)
    .eq("data_base", dataBase)
    .maybeSingle();
  if (existenteError) return { error: existenteError.message };
  if (existente?.lancamento_id) {
    return {
      error: `Esse grupo já tem um lançamento gerado para ${dataBase} — veja em Ajustes em vez de registrar de novo.`,
    };
  }

  const payload = {
    org_id: currentOrgId,
    ativo_id: null,
    conta_acruo_code: contaAcruoCode,
    conta_receita_code: contaReceitaCode,
    nome_grupo: nomeGrupo,
    data_base: dataBase,
    data_base_anterior: null,
    valor_reportado_banco: valorBanco,
    saldo_contabil_antes: saldoAtual,
    acruo_calculado_interno: acruoCalculadoInterno,
    diferenca,
    fonte,
    observacoes,
  };

  const { error } = existente
    ? await supabase.from("ajustes_acruo").update(payload).eq("id", existente.id)
    : await supabase.from("ajustes_acruo").insert({ ...payload, lancamento_id: null });
  if (error) return { error: error.message };

  revalidarTelasContabeis();

  if (Math.abs(diferenca) < 0.01) {
    return { aviso: "Apuração registrada. Valor do banco já bate com a contabilidade — nenhum lançamento será necessário." };
  }
  return { aviso: "Apuração registrada. Revise os números e clique em \"Lançar no Diário\" na tabela abaixo para confirmar." };
}

/**
 * Gera o lançamento contábil de uma apuração já registrada, depois que o responsável revisou e
 * aprovou os números (saldo contábil, cálculo interno e valor informado pelo banco). Recalcula o
 * saldo contábil e a diferença na hora — como estavam na data-base da apuração — em vez de reusar
 * os valores gravados no momento do registro, para o lançamento refletir a contabilidade mais
 * atual (por exemplo, se outro lançamento retroativo à mesma data-base entrou nesse meio-tempo).
 */
export async function lancarAjusteAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) {
    return { error: "Seu papel (viewer) não permite lançar ajustes." };
  }

  const id = String(formData.get("id") || "").trim();
  if (!id) return { error: "Apuração inválida." };

  const { data: ajuste, error: fetchError } = await supabase
    .from("ajustes_acruo")
    .select("*")
    .eq("org_id", currentOrgId)
    .eq("id", id)
    .maybeSingle();
  if (fetchError) return { error: fetchError.message };
  if (!ajuste) return { error: "Apuração não encontrada." };
  if (ajuste.lancamento_id) return { error: "Essa apuração já tem um lançamento gerado." };

  // Defesa extra contra duplicata: mesmo que duas propostas pendentes do mesmo grupo/data-base
  // tenham escapado (uma delas vindo de antes desse índice existir), nunca gera um SEGUNDO
  // lançamento pro mesmo período — melhor parar e pedir pra excluir a duplicata antes.
  const { data: outraJaLancada, error: outraError } = await supabase
    .from("ajustes_acruo")
    .select("id")
    .eq("org_id", currentOrgId)
    .eq("nome_grupo", ajuste.nome_grupo)
    .eq("data_base", ajuste.data_base)
    .not("lancamento_id", "is", null)
    .neq("id", id)
    .maybeSingle();
  if (outraError) return { error: outraError.message };
  if (outraJaLancada) {
    return {
      error:
        "Já existe outro lançamento gerado para esse mesmo grupo e data-base — isto parece uma apuração duplicada. Exclua esta antes de lançar.",
    };
  }

  const saldos = await getSaldosPorContaAteData(supabase, currentOrgId, ajuste.data_base);
  const saldoAtual = somarSaldo(saldos, ajuste.conta_acruo_code);
  const diferenca = Math.round((Number(ajuste.valor_reportado_banco) - saldoAtual) * 100) / 100;

  let lancamentoId: string | null = null;

  if (Math.abs(diferenca) >= 0.01) {
    const contaAcruoLancamento = primeiroCodigo(ajuste.conta_acruo_code);
    const contaReceitaLancamento = primeiroCodigo(ajuste.conta_receita_code);

    const { data: maxNumero } = await supabase
      .from("lancamentos")
      .select("numero")
      .eq("org_id", currentOrgId)
      .order("numero", { ascending: false })
      .limit(1)
      .maybeSingle();
    const numero = (maxNumero?.numero ?? 0) + 1;

    const linhas =
      diferenca > 0
        ? [
            { conta_code: contaAcruoLancamento, tipo: "D", valor: Math.abs(diferenca) },
            { conta_code: contaReceitaLancamento, tipo: "C", valor: Math.abs(diferenca) },
          ]
        : [
            { conta_code: contaReceitaLancamento, tipo: "D", valor: Math.abs(diferenca) },
            { conta_code: contaAcruoLancamento, tipo: "C", valor: Math.abs(diferenca) },
          ];

    const { data: lancId, error: lancError } = await supabase.rpc("create_lancamento", {
      p_org_id: currentOrgId,
      p_numero: numero,
      p_data: ajuste.data_base,
      p_historico: `Ajuste de acruamento — ${ajuste.nome_grupo} (${ajuste.fonte || "extrato do banco/custodiante"})`,
      p_linhas: linhas,
      p_intercompany_org_id: null,
    });
    if (lancError) return { error: lancError.message };
    lancamentoId = lancId as string;
  }

  const { error: updateError } = await supabase
    .from("ajustes_acruo")
    .update({
      saldo_contabil_antes: saldoAtual,
      diferenca,
      lancamento_id: lancamentoId,
    })
    .eq("org_id", currentOrgId)
    .eq("id", id);
  if (updateError) return { error: updateError.message };

  await avancarDataPagamentoAnteriorAposAjuste(supabase, currentOrgId, ajuste.nome_grupo, ajuste.data_base);

  revalidarTelasContabeis();

  if (Math.abs(diferenca) < 0.01) {
    return { aviso: "Valor do banco já bate com a contabilidade — nenhum lançamento foi necessário." };
  }
  return { aviso: "Lançamento gerado com sucesso no Diário." };
}

export async function deleteAjusteAction(formData: FormData) {
  const { supabase, currentOrgId, currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) return;

  const id = String(formData.get("id") || "");
  await supabase.from("ajustes_acruo").delete().eq("org_id", currentOrgId).eq("id", id);

  revalidatePath("/ajustes");
}
