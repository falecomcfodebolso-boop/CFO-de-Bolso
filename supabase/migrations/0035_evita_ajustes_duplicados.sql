-- Trava no banco contra o que já aconteceu na prática: reenviar o mesmo extrato em
-- Importar (ou na tela dedicada Ajustes -> Importar de PDF) gerava, a cada envio, uma
-- NOVA proposta de ajuste pendente para o mesmo grupo/ativo e mesma data-base, em vez de
-- atualizar a que já estava pendente -- acumulando duplicatas na tela de Ajustes.
-- Só uma proposta PENDENTE (lancamento_id ainda nulo) pode existir por grupo/ativo+data-base;
-- depois de lançada, ela fica "congelada" (lancamento_id preenchido) e uma nova pendente para
-- o mesmo período pode ser registrada de novo (ex.: uma correção), sem violar o índice.
create unique index if not exists ajustes_acruo_pendente_unico
  on ajustes_acruo (org_id, nome_grupo, data_base)
  where lancamento_id is null;

create unique index if not exists ajustes_marcacao_mercado_pendente_unico
  on ajustes_marcacao_mercado (org_id, ativo_id, data_base)
  where lancamento_id is null;
