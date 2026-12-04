# Copia diaria de Firebase a Google Sheets

Todas las noches a las 23:00 (hora de Costa Rica) copia ventas, salidas, clientes,
movimientos del banco, cierres de caja y el último conteo de inventario a la hoja
**"Patas CR – Datos (no editar)"**, en la carpeta **"Patas CR – Datos"** del Drive de la
cuenta de Patas. Solo lee Firebase: la cuenta de servicio no tiene permiso de escritura.

Todo se hace con la cuenta de Google de Patas (patasybigotescr@gmail.com).

## 1. Cuenta de servicio de solo lectura (Google Cloud, una vez)

1. Entrá a https://console.cloud.google.com/iam-admin/serviceaccounts?project=patascr-tienda
2. **Crear cuenta de servicio** → nombre `copia-sheets` → Crear y continuar.
3. Rol: **Cloud Datastore Viewer** (`roles/datastore.viewer`). Ningún otro → Listo.
4. Abrí la cuenta `copia-sheets` → pestaña **Claves** → Agregar clave → Crear clave nueva → **JSON**.
   Se descarga un archivo `.json`. Ese archivo es la llave: no lo mandés por chat ni correo.

## 2. El script (Apps Script, una vez)

1. Entrá a https://script.google.com con la cuenta de Patas → **Nuevo proyecto**.
   Nombre: `Patas CR – copia diaria`.
2. Borrá lo que trae `Código.gs` y pegá todo el contenido de `Codigo.gs`.
3. Engranaje (**Configuración del proyecto**):
   - Marcá "Mostrar el archivo de manifiesto appsscript.json" y pegá ahí `appsscript.json`.
   - Zona horaria: `(GMT-06:00) Costa Rica`.
   - **Propiedades del script** → Agregar propiedad: nombre `LLAVE_FIRESTORE`, valor: todo el
     texto del archivo `.json` del paso 1.
4. En el editor elegí la función **instalar** → Ejecutar → aceptá los permisos.
   Crea la carpeta, la hoja, la protege y programa el activador de las 23:00.
5. Elegí la función **copiaDiaria** → Ejecutar. Es la primera copia, con todo el historial.
6. Borrá el archivo `.json` de Descargas.

## 3. Compartir con Claude

En Drive, la hoja → Compartir → la cuenta de Google conectada a Claude → **Lector**.

## Cómo leer la hoja

- **ventas, salidas y movimientos_banco** se actualizan por id. La columna `estado` dice
  `activa` o `borrada en el app · vista AAAA-MM-DD`. **Para totales, filtrar `estado = activa`.**
  `editada` trae el día en que la copia vio un cambio en ese registro.
- **clientes, inventario y caja** se reescriben completas cada noche.
- **_log** tiene una fila por corrida: OK con las filas por pestaña, o el error.
  Si falla, también llega un correo "Error copia diaria Patas" y la hoja queda como estaba.

Revisión de noviembre: en `ventas`, sumá `monto` con `fecha` de 2026-11 y `estado = activa`.
Tiene que dar lo mismo que el CSV del app.

## Lo que el app no guarda hoy (columnas vacías o derivadas)

| Columna | Situación |
|---|---|
| ventas.descuento | No se guarda. Se calcula: precio de lista de las líneas menos lo cobrado. Solo en ventas por línea. |
| ventas.registrado_por | Es el correo con que se entró al app. Si dos personas usan la misma cuenta, no se distingue quién fue. |
| ventas.editada / anulada | El app edita sin marca y **borra** en vez de anular. La copia lo detecta comparando con la noche anterior. |
| salidas.proveedor, numero_factura | No existen en el app. Vacías. |
| clientes.especie, fecha_registro | No se guardan. Vacías. |
| movimientos_puntos | Solo las sumas, sacadas de cada venta. Los canjes se hacen en PassKit y no llegan a Firebase. |
| inventario | Solo el último conteo, en colones a costo. No hay conteo por producto. |
| caja | Sale de los cierres de caja. "apertura" es el fondo más las monedas del cierre anterior; no hay apertura aparte. |
