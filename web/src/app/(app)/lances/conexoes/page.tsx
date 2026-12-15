"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Bloco, Estados, type ItemEstado } from "@/components/painel";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { dataHora, useSessao } from "@/lib/sessao";
import type { RespostaConfiguracaoCanopus, SituacaoGoogleDrive, SituacaoNewcon } from "@/lib/tipos";

// Conexões do serviço de Lances. Ele não manda WhatsApp: as contas de terceiros que ele usa são
// o **Newcon** (credenciais só no servidor, nunca na tela) e o **Google Drive**, que recebe o
// comprovante de cada lance registrado. Esta tela é a resposta para "por que o comprovante não
// chegou na pasta?" — antes dela isso só se via por `make google-status`, no terminal.
//
// O token do Google é importado no servidor (make google-token) e a pasta é escolhida em
// Configurações. Editável aqui só a senha do Newcon: ela expira (issue #158), e trocá-la não
// pode depender de ssh na VM.

export default function PaginaConexoesLances() {
  const sessao = useSessao();
  if (sessao.data?.usuario.perfil !== "admin") {
    return (
      <Alert>
        <AlertTitle>Só administradores</AlertTitle>
        <AlertDescription>
          A situação da conta do Google é de administrador. A pasta dos comprovantes aparece em{" "}
          <Link href="/lances/configuracao" className="underline underline-offset-4">
            Configurações
          </Link>
          .
        </AlertDescription>
      </Alert>
    );
  }
  return <Conexoes />;
}

function Conexoes() {
  const drive = useQuery({
    queryKey: ["integracao-google-drive"],
    queryFn: () => api<SituacaoGoogleDrive>("/integracoes/google-drive"),
  });
  const config = useQuery({
    queryKey: ["configuracao-canopus"],
    queryFn: () => api<RespostaConfiguracaoCanopus>("/configuracao/canopus"),
  });
  const newcon = useQuery({
    queryKey: ["integracao-newcon"],
    queryFn: () => api<SituacaoNewcon>("/integracoes/newcon"),
  });

  const erro = drive.error ?? config.error ?? newcon.error;
  if (erro) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{erro.message}</AlertDescription>
      </Alert>
    );
  }
  if (!drive.data || !config.data || !newcon.data) {
    return <Skeleton className="h-72 w-full max-w-3xl" />;
  }

  const d = drive.data;
  const c = config.data.configuracao;
  const pronto = d.token_importado && d.client_configurado && d.cofre_configurado && d.pasta_origem !== "nenhuma";

  const google: ItemEstado[] = [
    {
      rotulo: "Token da conta",
      valor: d.token_importado ? "importado" : "não importado",
      tom: d.token_importado ? "ok" : "erro",
      detalhe: d.token_importado ? dataHora(d.token_atualizado_em) : undefined,
    },
    {
      rotulo: "Aplicativo OAuth",
      valor: d.client_configurado ? "configurado" : "faltando",
      tom: d.client_configurado ? "ok" : "erro",
      detalhe: "GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET",
    },
    {
      rotulo: "Cofre dos segredos",
      valor: d.cofre_configurado ? "configurado" : "faltando",
      tom: d.cofre_configurado ? "ok" : "erro",
      detalhe: "CHAVE_CRIPTOGRAFIA",
    },
    {
      rotulo: "Pasta dos comprovantes",
      valor: d.pasta_origem === "nenhuma" ? "nenhuma" : <span className="font-mono text-xs">{c.drive_pasta_em_vigor}</span>,
      tom: d.pasta_origem === "nenhuma" ? "aviso" : "neutro",
      detalhe:
        d.pasta_origem === "ambiente" ? "definida no servidor" : d.pasta_origem === "configuracao" ? "escolhida na tela" : undefined,
    },
  ];

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <Bloco
        titulo="Google Drive"
        descricao="Para onde sobe o PDF de cada lance registrado, com o mesmo nome de arquivo do script antigo."
        tom={pronto ? "ok" : "aviso"}
        acoes={
          <Link href="/lances/configuracao" className={buttonVariants({ variant: "outline", size: "sm" })}>
            Trocar a pasta
          </Link>
        }
      >
        <Estados itens={google} />
        {!pronto && (
          <Alert>
            <AlertTitle>O comprovante não vai subir</AlertTitle>
            <AlertDescription>
              {!d.token_importado && "Falta importar o token da conta do Google no servidor (make google-token). "}
              {!d.client_configurado && "Falta o aplicativo OAuth no deploy/.env. "}
              {!d.cofre_configurado && "Sem CHAVE_CRIPTOGRAFIA a API não decifra o token guardado. "}
              {d.pasta_origem === "nenhuma" && "Falta escolher a pasta em Configurações. "}
              O lance continua sendo registrado e o PDF fica guardado na plataforma: dá para enviá-lo ao Drive
              depois, pela ficha do cliente.
            </AlertDescription>
          </Alert>
        )}
      </Bloco>

      <Newcon newcon={newcon.data} lanceRealHabilitado={d.lance_real_habilitado} />
    </div>
  );
}

// O Newcon é a conta de terceiros do serviço de Lances. A senha dele expira: em 09/12/2026 ela
// expirou, o dry-run automático do dia 10 falhou com "Usuário ou senha inválida." e os lances do
// mês não saíram. Agora um admin guarda a senha nova aqui — a troca DENTRO do Newcon continua
// sendo feita por uma pessoa, no site deles.
function Newcon({ newcon, lanceRealHabilitado }: { newcon: SituacaoNewcon; lanceRealHabilitado: boolean }) {
  const [trocando, setTrocando] = useState(false);
  const naPlataforma = newcon.origem === "plataforma";

  const itens: ItemEstado[] = [
    {
      rotulo: "Usuário",
      valor: naPlataforma ? <span className="font-mono text-xs">{newcon.usuario}</span> : "definido no servidor",
      detalhe: naPlataforma ? "cadastrado nesta tela" : "NEWCON_USER, no worker",
    },
    {
      rotulo: "Senha",
      valor: newcon.problema ? "não decifra" : naPlataforma ? "cadastrada nesta tela" : "só no servidor",
      tom: newcon.problema ? "erro" : "neutro",
      detalhe: newcon.problema
        ? undefined
        : naPlataforma
          ? `trocada em ${dataHora(newcon.atualizado_em)}${newcon.trocada_por ? ` por ${newcon.trocada_por}` : ""}`
          : "NEWCON_PASS, no worker",
    },
    {
      rotulo: "Lance real",
      valor: lanceRealHabilitado ? "liberado" : "bloqueado",
      tom: lanceRealHabilitado ? "aviso" : "neutro",
      detalhe: "LANCE_REAL_HABILITADO",
    },
  ];

  return (
    <Bloco
      titulo="Newcon (Canopus)"
      descricao="O site onde o worker credencia os lances."
      tom={newcon.problema ? "erro" : lanceRealHabilitado ? "aviso" : "neutro"}
      acoes={
        !trocando && (
          <Button variant="outline" size="sm" onClick={() => setTrocando(true)}>
            Trocar a senha
          </Button>
        )
      }
    >
      <Estados itens={itens} />

      {newcon.problema && (
        <Alert variant="destructive">
          <AlertTitle>A senha guardada não abre</AlertTitle>
          <AlertDescription>
            {newcon.problema} Enquanto isso o worker usa a senha do servidor (NEWCON_PASS). Cadastre a senha de
            novo para resolver.
          </AlertDescription>
        </Alert>
      )}

      {trocando ? (
        <FormularioSenhaNewcon newcon={newcon} aoFechar={() => setTrocando(false)} />
      ) : (
        <p className="text-sm text-muted-foreground">
          A sessão do Newcon não se conecta por aqui: o worker entra no site a cada execução, com as credenciais
          em vigor, e só uma execução roda por vez. A senha é lida no começo de cada execução, então a troca vale
          na próxima — sem reiniciar nada. Uma execução que não sai da fila costuma ser o worker fora do ar — veja
          o{" "}
          <Link href="/status" className="underline underline-offset-4">
            status da plataforma
          </Link>
          .
        </p>
      )}
    </Bloco>
  );
}

function FormularioSenhaNewcon({ newcon, aoFechar }: { newcon: SituacaoNewcon; aoFechar: () => void }) {
  const queryClient = useQueryClient();
  const [usuario, setUsuario] = useState(newcon.usuario ?? "");
  const [senha, setSenha] = useState("");

  const salvar = useMutation({
    mutationFn: () => api<SituacaoNewcon>("/integracoes/newcon", { metodo: "PUT", json: { usuario, senha } }),
    onSuccess: () => {
      toast.success("Senha do Newcon guardada. Vale na próxima execução.");
      setSenha("");
      aoFechar();
      queryClient.invalidateQueries({ queryKey: ["integracao-newcon"] });
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <form
      className="flex flex-col gap-4 rounded-lg border bg-muted/30 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        salvar.mutate();
      }}
    >
      <Alert>
        <AlertTitle>Troque primeiro no Newcon</AlertTitle>
        <AlertDescription>
          A plataforma não troca a senha no site da Canopus: alguém troca lá e guarda aqui a senha nova. Ela é
          usada no login de cada execução, então vale da próxima em diante — a que já está rodando não muda.
        </AlertDescription>
      </Alert>

      <div className="grid gap-2">
        <Label htmlFor="newcon-usuario">Usuário (acesso)</Label>
        <Input
          id="newcon-usuario"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={100}
          value={usuario}
          onChange={(e) => setUsuario(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">O número de acesso do Newcon, o mesmo da tela de login.</p>
      </div>

      <div className="grid gap-2">
        <Label htmlFor="newcon-senha">Senha nova</Label>
        <Input
          id="newcon-senha"
          // Segredo: sem preenchimento automático, sem histórico do navegador.
          type="password"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={200}
          value={senha}
          onChange={(e) => setSenha(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Guardada cifrada no banco e nunca mostrada de volta — nem para quem a cadastrou.
        </p>
      </div>

      <div className="flex gap-2">
        <Button type="submit" disabled={salvar.isPending || !usuario.trim() || !senha.trim()}>
          {salvar.isPending ? "Guardando…" : "Guardar"}
        </Button>
        <Button type="button" variant="outline" disabled={salvar.isPending} onClick={aoFechar}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}
