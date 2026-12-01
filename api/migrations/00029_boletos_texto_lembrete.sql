-- +goose Up
-- O texto do **lembrete do dia 14** passa a ser o que o usuário escreveu em 30/11/2026: ele
-- trata a pessoa pelo primeiro nome ({nome}), explica que o acompanhamento existe para que
-- todos participem da assembleia e pede para desconsiderar quem já pagou.
--
-- Duas coisas mudam de propósito em relação à 00019:
--
--  * o padrão **personaliza** (até aqui nenhum dos dois usava {nome}, para ser "a mesma
--    mensagem para todos"; continua sendo o mesmo texto para todos, só com o nome de quem
--    recebe, que a plataforma preenche no envio);
--  * o padrão do lembrete **não** avisa mais que a mensagem é automática e que o número não
--    recebe respostas. Isso foi perguntado ao usuário com a decisão de 20/10/2026 em mão e ele
--    escolheu o texto literal, ciente de que quem responder ao lembrete não será atendido. O
--    texto do **envio** (dia 8) continua com o aviso, sem mudança.
--
-- O padrão é o mesmo de api/internal/mensagem (PadraoCobranca), fixado por teste lá.
ALTER TABLE boletos.configuracao
    ALTER COLUMN texto_cobranca SET DEFAULT
        E'Oi {nome}, tudo bom?\n\n'
        'Como parte de nosso trabalho e compromisso com você, fazemos o acompanhamento para que '
        'todos participem da assembleia. Queremos a sua contemplação! 😊 Para tanto, é necessário '
        'estar em dia com seu investimento antes da assembleia que se aproxima.\n\n'
        'Caso já tenha pago o boleto, desconsidere essa mensagem. É apenas o nosso cuidado com o '
        'seu futuro! ❤️';

-- A linha que já existe recebe o texto novo **só se ainda estiver com o padrão da 00019**:
-- texto editado na tela é escolha de alguém e não se sobrescreve por migração.
UPDATE boletos.configuracao
SET texto_cobranca = DEFAULT
WHERE texto_cobranca =
        E'Olá! Vimos que seu investimento para construção do seu patrimônio ainda está disponível para pagamento.\n\n'
        'Ainda dá tempo de participar da assembleia do mês.\n\n'
        'Caso já tenha pago, desconsidere esta mensagem.\n\n'
        'Esta é uma mensagem automática: este número não recebe respostas.';

-- +goose Down
-- Volta o padrão da 00019 e desfaz a troca apenas onde o texto é o novo padrão.
ALTER TABLE boletos.configuracao
    ALTER COLUMN texto_cobranca SET DEFAULT
        E'Olá! Vimos que seu investimento para construção do seu patrimônio ainda está disponível para pagamento.\n\n'
        'Ainda dá tempo de participar da assembleia do mês.\n\n'
        'Caso já tenha pago, desconsidere esta mensagem.\n\n'
        'Esta é uma mensagem automática: este número não recebe respostas.';

UPDATE boletos.configuracao
SET texto_cobranca = DEFAULT
WHERE texto_cobranca =
        E'Oi {nome}, tudo bom?\n\n'
        'Como parte de nosso trabalho e compromisso com você, fazemos o acompanhamento para que '
        'todos participem da assembleia. Queremos a sua contemplação! 😊 Para tanto, é necessário '
        'estar em dia com seu investimento antes da assembleia que se aproxima.\n\n'
        'Caso já tenha pago o boleto, desconsidere essa mensagem. É apenas o nosso cuidado com o '
        'seu futuro! ❤️';
