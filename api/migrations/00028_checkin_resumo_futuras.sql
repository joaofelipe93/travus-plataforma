-- +goose Up
-- Reservas futuras avisadas todos os dias, não só na véspera e no dia (decisão do usuário,
-- 30/11/2026): um terceiro tipo de resumo diário, "futuras", com os check-ins de depois de
-- amanhã até o fim da janela (RESUMO_DIAS_FUTURAS, padrão 7 dias) numa mensagem só.
--
-- Atenção ao significado de `data` nesse tipo: nos resumos "hoje" e "amanha" ela é o DIA DO
-- CHECK-IN que a mensagem lista; em "futuras" é o DIA EM QUE O RESUMO SAIU, e é o que faz o
-- UNIQUE (tipo, data) valer como "um por dia". Por isso o notificador só consulta `hoje` e
-- `amanha` para saber se uma reserva chegou tarde demais para o resumo do dia dela.
ALTER TABLE checkin.resumos DROP CONSTRAINT resumos_tipo_check;
ALTER TABLE checkin.resumos
    ADD CONSTRAINT resumos_tipo_check CHECK (tipo IN ('hoje', 'amanha', 'futuras'));

-- +goose Down
-- As mensagens do resumo de futuras apontam para ele: sem apagá-las, o DELETE abaixo falha.
DELETE FROM checkin.mensagens
    WHERE resumo_id IN (SELECT id FROM checkin.resumos WHERE tipo = 'futuras');
DELETE FROM checkin.resumos WHERE tipo = 'futuras';
ALTER TABLE checkin.resumos DROP CONSTRAINT resumos_tipo_check;
ALTER TABLE checkin.resumos
    ADD CONSTRAINT resumos_tipo_check CHECK (tipo IN ('hoje', 'amanha'));
