import { z } from 'zod'
import { existsSync } from 'node:fs'

// Node 24 carrega .env nativamente — sem dotenv. Variáveis já definidas no
// ambiente (PM2, systemd) têm precedência e não são sobrescritas.
if (existsSync('.env')) {
  process.loadEnvFile('.env')
}

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z
    .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
    .default('info'),

  // `pretty` deixa `pm2 logs` legível; `json` é para quando a saída for coletada
  // por um agregador (Loki, Datadog...). Cores só saem se houver TTY.
  LOG_FORMAT: z.enum(['pretty', 'json']).default('pretty'),

  // Token do webhook (header `x-webhook-token`), o que o provedor conhece.
  WEBHOOK_SECRET: z.string().min(8, 'WEBHOOK_SECRET precisa ter ao menos 8 caracteres'),

  // Token das rotas de administração (/whatsapp/*, /events), só da API da plataforma.
  ADMIN_TOKEN: z.string().min(32, 'ADMIN_TOKEN precisa ter ao menos 32 caracteres'),

  // Grupo usado enquanto o admin não escolhe um pela tela (checkin.configuracao). Opcional:
  // sem nenhum dos dois, os eventos são gravados sem envio.
  WHATSAPP_GROUP_JID: z
    .string()
    .regex(/@g\.us$/, 'WHATSAPP_GROUP_JID deve terminar em @g.us')
    .optional(),

  AUTH_DIR: z.string().default('./data/auth_info'),

  // Resumo diário (issue #17): "para Amanhã" às 17h e "para Hoje" às 08h, no fuso das pousadas.
  RESUMO_FUSO: z
    .string()
    .default('America/Sao_Paulo')
    .refine((fuso) => {
      try {
        new Intl.DateTimeFormat('pt-BR', { timeZone: fuso })
        return true
      } catch {
        return false
      }
    }, 'RESUMO_FUSO deve ser um fuso IANA (ex.: America/Sao_Paulo)'),
  RESUMO_HORA_HOJE: z.coerce.number().int().min(0).max(23).default(8),
  RESUMO_HORA_AMANHA: z.coerce.number().int().min(0).max(23).default(17),

  // Reservas futuras todo dia (decisão do usuário, 30/11/2026), e não só na véspera: um resumo
  // às RESUMO_HORA_FUTURAS com os check-ins de DEPOIS DE AMANHÃ até RESUMO_DIAS_FUTURAS dias à
  // frente. Hoje e amanhã ficam fora porque já têm resumo próprio — daí o mínimo de 2 dias,
  // abaixo do qual a janela seria vazia.
  RESUMO_HORA_FUTURAS: z.coerce.number().int().min(0).max(23).default(8),
  RESUMO_DIAS_FUTURAS: z.coerce.number().int().min(2).max(90).default(7),

  // Postgres da plataforma, com o papel `checkin` (só enxerga o schema checkin).
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL deve ser uma URL postgres://'),
})

function load() {
  // String vazia no .env deve valer como "não definido".
  const raw = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined && v !== ''),
  )

  const result = schema.safeParse(raw)
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n')
    console.error(`Configuração inválida:\n${issues}\n\nVeja .env.example`)
    process.exit(1)
  }
  return result.data
}

export const env = load()
export type Env = typeof env
