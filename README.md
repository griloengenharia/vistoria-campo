# Vistoria Campo

Aplicativo para registrar vistorias em campo pelo celular (Android, navegador Chrome), com fotos, vídeos curtos e notas de voz.

- Abre e funciona sem internet depois de instalado na tela inicial.
- O que é registrado fica guardado no próprio aparelho até ser enviado.
- O aplicativo só funciona depois de ativado com um arquivo ou um link de ativação, entregue a cada pessoa autorizada.

## O que há neste repositório

Somente os arquivos do aplicativo, servidos pelo GitHub Pages:

| Arquivo | Para que serve |
| --- | --- |
| `index.html` | A tela do aplicativo. |
| `app.js` | O funcionamento do aplicativo. |
| `sw.js` | Guarda os arquivos no aparelho para o aplicativo abrir sem internet. |
| `manifest.webmanifest` | Nome, cores e ícones usados na instalação. |
| `icons/` | Ícones do aplicativo. |
| `.nojekyll` | Pede ao GitHub Pages que publique os arquivos como estão. |

Este repositório não guarda dados de vistorias, de clientes ou de pessoas, nem chaves de acesso. Não coloque esse tipo de informação aqui, porque o repositório é público.

## Versão

A versão aparece no rodapé do aplicativo. Ao mudar qualquer arquivo, o número da versão é alterado em `app.js` e em `sw.js` (o mesmo número nos dois), e o aplicativo avisa quem já o tem instalado de que há uma atualização.
