# Changelog

## 1.3.0

- Retirado el pivote al módulo RASTRO USER. Los correos mantienen las búsquedas en Google y GitHub.

- Identidad RASTRO CONTACT en consola, popup e iconos.
- Apertura de casos locales, selección explícita de pestaña y aislamiento entre investigaciones simultáneas.
- Conservación de fuentes al correlacionar contactos y acceso directo a cada URL desde las fichas.
- Cancelación del rastreo, selección de páginas e histórico. Registro de capturas fallidas y recuento de capturas procesadas.
- Extracción de resultados en el proceso de fondo para evitar transferir el HTML completo a la consola. Lectura limitada por bytes.
- Identificación social por dominio exacto o subdominio. CSV preparado para hojas de cálculo.



## 1.2.0 — 2026-09-17

- El análisis principal rastrea automáticamente el sitio actual tras autorización del usuario.
- Rastreo limitado a 30 páginas y dos niveles, priorizando páginas de contacto, legales, empresa, soporte y ubicaciones.
- Descubrimiento adicional mediante `sitemap.xml`, `sitemap_index.xml` y rutas habituales.
- Deduplicación de URLs, eliminación de parámetros de seguimiento y exclusión de archivos no HTML.
- Registro de páginas analizadas y errores en Fuentes y metadatos.
- Se conserva el análisis manual de páginas seleccionadas y el módulo histórico CDX.

## 1.1.1 — 2026-09-13

- Preparación del proyecto para publicación pública en GitHub.
- Integración y conservación del logotipo oficial de RASTRO facilitado por S3GAD3.
- Revisión de permisos y eliminación de recursos web accesibles innecesarios.
- Endurecimiento del manejo de errores y limpieza de controladores de análisis histórico.
- Validación de tipo/tamaño de contenido en páginas internas y snapshots históricos.
- Añadidos `THIRD_PARTY_NOTICES.md`, `.gitignore` y documentación ampliada.
- Documentación específica para Chrome, Edge y Brave.

## 1.1.0

- Extracción de correos ampliada: texto, HTML, `mailto:`, atributos, JSON-LD, ofuscación y Cloudflare Email Protection.
- Filtro de falsos positivos de correo.
- Extracción telefónica más estricta con prioridad para `tel:` y datos estructurados.
- Normalización de números españoles y filtro contextual de secuencias que no son teléfonos.
- Aplicación del mismo motor a páginas internas y snapshots históricos.
- Integración del logotipo oficial de RASTRO.
