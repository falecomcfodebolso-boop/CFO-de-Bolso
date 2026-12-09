import { requireOrgContext, canWrite } from "@/lib/org";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ImportarPortfolioForm } from "./importar-form";

export default async function ImportarPortfolioPage() {
  const { currentMembership } = await requireOrgContext();
  if (!canWrite(currentMembership.role)) redirect("/carteira");

  const currency = currentMembership.organizations?.base_currency ?? "USD";

  return (
    <div className="space-y-4">
      <div>
        <Link href="/carteira" className="text-sm text-slate-500 hover:underline">
          ← Voltar para Carteira
        </Link>
        <h1 className="text-xl font-semibold text-slate-900 mt-1">Importar posições de um PDF de custódia</h1>
        <div className="mt-2 max-w-3xl rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <strong>Você provavelmente não precisa desta tela.</strong> Ao enviar o extrato em{" "}
          <Link href="/importar" className="underline">
            Importar
          </Link>
          , o mesmo PDF já é lido em busca de ativos novos e aparece pra revisão ali mesmo, na hora. Use esta tela
          separada só se quiser cadastrar ativos a partir de um PDF de custódia avulso, sem passar pelo fluxo normal
          de importação.
        </div>
        <p className="text-sm text-slate-500 mt-2">
          Envie o PDF do extrato da sua conta de investimentos/custódia (ex: Bradesco Bank International). O
          sistema lê a seção &ldquo;Portfolio Holdings&rdquo; e sugere os ativos a cadastrar — você revisa,
          edita e escolhe quais realmente criar antes de qualquer coisa ser gravada. Se o PDF combinar vários
          meses, só o mês mais recente é considerado.
        </p>
      </div>

      <ImportarPortfolioForm moeda={currency} />
    </div>
  );
}
