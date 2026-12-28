/**
 * Um PDF de uma página, montado aqui mesmo, para a **mensagem de teste com anexo**.
 *
 * Por que isto existe: até 28/12/2026 a mensagem de teste mandava só texto, e por isso não
 * havia como conferir o envio de **documento** sem criar uma rodada de verdade, que sai para o
 * WhatsApp de um cliente. Quando o anexo parou de ser entregue, foram duas rodadas reais só para
 * descobrir o sintoma. Com um PDF nosso, o admin confere no próprio número.
 *
 * Nada de dado de cliente aqui dentro: o conteúdo é fixo. E não se usa um boleto de verdade
 * como amostra justamente por isso.
 */

const TEXTO = 'Travus Plataforma - teste de envio de anexo'

/** Monta o arquivo com a tabela `xref` correta, senão o leitor do celular recusa abrir. */
export function pdfDeTeste(agora = new Date()): Buffer {
  const conteudo =
    `BT /F1 16 Tf 60 780 Td (${TEXTO}) Tj ET\n` +
    `BT /F1 11 Tf 60 750 Td (Gerado em ${agora.toISOString().slice(0, 19).replace('T', ' ')} UTC) Tj ET\n` +
    'BT /F1 11 Tf 60 730 Td (Se voce recebeu este PDF, o envio de documentos esta funcionando.) Tj ET\n'

  const objetos = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
      '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(conteudo)} >>\nstream\n${conteudo}endstream`,
  ]

  const pedacos: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const deslocamentos: number[] = []
  let posicao = pedacos[0]!.length
  objetos.forEach((corpo, i) => {
    const obj = Buffer.from(`${i + 1} 0 obj\n${corpo}\nendobj\n`)
    deslocamentos.push(posicao)
    pedacos.push(obj)
    posicao += obj.length
  })

  const xref =
    `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n` +
    deslocamentos.map((d) => `${String(d).padStart(10, '0')} 00000 n \n`).join('')
  pedacos.push(Buffer.from(xref))
  pedacos.push(
    Buffer.from(
      `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${posicao}\n%%EOF\n`,
    ),
  )
  return Buffer.concat(pedacos)
}

/** Nome do arquivo que o cliente vê. Não imita boleto: ninguém deve confundir com cobrança. */
export const NOME_PDF_DE_TESTE = 'teste-travus-plataforma.pdf'
