import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { useConfiguracion } from '../hooks/useConfiguracion';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { ComprobanteImpreso } from '../components/ComprobanteImpreso';
import { LiquidacionComprobanteBody, type Liquidacion, type GastoDetalle, type LiquidacionItem } from '../components/LiquidacionComprobante';
import { descargarPdfComprobante, guardarPdfComprobante } from '../lib/pdfComprobante';
import { formatMoney, mesActualStr, mesLabel, nombreArchivoComprobante, sumarMesesStr } from '../lib/format';
import { splitDescripcionCuenta, combinarDescripcionCuenta, esServicioConCuenta } from '../lib/itemServicioCuenta';
import { SeccionGuia } from '../components/SeccionGuia';

interface Configuracion {
  empresaNombre: string;
  empresaDireccion: string;
  empresaContacto: string;
  publicoMatricula: string;
}

interface Propietario {
  id: string;
  nombre: string;
  telefono: string | null;
  telefonos?: string[];
  email: string | null;
  grandesActivos: boolean;
}

interface Propiedad {
  id: string;
  nombre: string;
  modalidad: 'ALQUILER' | 'VENTA';
  propietarioId: string;
  inquilino: { nombre: string } | null;
}

interface FilaCobro {
  propiedadId: string;
  estado: 'PAGADO' | 'PENDIENTE' | 'IMPAGO' | 'IMPAGO_CON_MORA' | 'NO_CORRESPONDE';
}

interface ResumenMes {
  filas: FilaCobro[];
}

// Vista previa (sin persistir) que devuelve GET .../preview — misma forma
// que el detalle ya emitido, salvo que trae `propiedadNombre` en vez de
// `propiedad.nombre` (no viene de una relación Prisma) y el % de honorarios
// resuelto, para poder recalcular el monto en vivo si se edita el Alquiler.
interface DetallePreview {
  propiedadId: string;
  propiedadNombre: string;
  cobradoTotal: number;
  gastosAbsorbidos: number;
  gastosDetalle: GastoDetalle[];
  honorarios: number;
  porcentajeHonorarios: number;
  honorariosAdministracion: number;
  porcentajeHonorariosAdministracion: number;
  neto: number;
  items: LiquidacionItem[];
}

interface ItemEditable {
  descripcion: string;
  cuenta: string;
  monto: string;
  numeroLiquidacion: string;
}

// Mismas descripciones base que `SERVICIO_DESCRIPCION` en el backend
// (`common/servicios-facturables.util.ts`) — usado para reconocer, entre los
// ítems de cada propiedad, cuáles son servicios (y no Alquiler/Deuda
// arrastrada/Mora/ítems sueltos) al precargar "Servicios a descontar" con
// los que se repiten en TODAS las propiedades de la liquidación.
const SERVICIOS_BASE = new Set([
  'Expensas del mes',
  'Usina',
  'Camuzzi',
  'Obras Sanitarias',
  'Retributivas de Servicios',
  'Cloacas',
  'Gas envasado',
  'Sistema biodigestor',
]);

// Total de servicios de TODAS las propiedades del propietario (incluidas
// las que alquila la inmobiliaria — § corregido 2026-09-16, ver comentario
// en LiquidacionAjusteServicio en schema.prisma) — se cargan a mano cada
// vez, sin propiedad ni factura detrás, más simple que `ItemEditable` (sin
// cuenta, que no aplica acá).
interface AjusteEditable {
  descripcion: string;
  monto: string;
  numeroLiquidacion: string;
}

// Estado binario del mes en curso (mismo criterio que Panel General e
// Inquilinos y Cobros). El boceto usa acá una taxonomía más fina
// (activo/alerta/vencido/porvencer) que depende de días de alerta
// configurables — todavía no expuesta por la API, así que las propiedades
// alquiladas muestran el mismo badge Pagado/No pagado que el resto del admin.
const ESTADO_LABEL: Record<FilaCobro['estado'], { texto: string; clase: string }> = {
  PAGADO: { texto: 'Pagado', clase: 'activo' },
  PENDIENTE: { texto: 'No pagado', clase: 'vencido' },
  IMPAGO: { texto: 'No pagado', clase: 'vencido' },
  IMPAGO_CON_MORA: { texto: 'No pagado', clase: 'vencido' },
  NO_CORRESPONDE: { texto: '—', clase: '' },
};

function iniciales(nombre: string) {
  return nombre
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function telefonosPropietario(propietario: Propietario) {
  const telefonos = propietario.telefonos?.length ? propietario.telefonos : [propietario.telefono ?? ''];
  const vistos = new Set<string>();
  return telefonos.map((telefono) => telefono.trim()).filter((telefono) => {
    const numero = numeroWhatsapp(telefono);
    if (!numero || vistos.has(numero)) return false;
    vistos.add(numero);
    return true;
  });
}

function numeroWhatsapp(telefono: string) {
  return telefono.replace(/\D/g, '');
}

export function PropietariosPage() {
  // Mes de la liquidación a imprimir — no tiene por qué ser el actual: se
  // puede armar por adelantado la de un mes próximo (pedido del usuario).
  // También mueve el mes de `resumenMes` (los badges Pagado/No pagado de
  // cada propiedad), para que reflejen el mismo período que se está por
  // liquidar en vez de siempre el actual.
  const [mes, setMes] = useState(mesActualStr());
  const [liqDe, setLiqDe] = useState<Propietario | null>(null);
  const [editDe, setEditDe] = useState<Propietario | null>(null);
  const qc = useQueryClient();

  const propietarios = useQuery({
    queryKey: ['propietarios'],
    queryFn: () => api.get<Propietario[]>('/propietarios'),
  });
  const propiedades = useQuery({
    queryKey: ['propiedades'],
    queryFn: () => api.get<Propiedad[]>('/propiedades'),
  });
  const resumenMes = useQuery({
    queryKey: ['cobros', 'mes', mes],
    queryFn: () => api.get<ResumenMes>(`/cobros/mes/${mes}`),
  });
  // Propietarios que ya tienen la liquidación de este mes emitida — badge
  // "Emitido" en la tarjeta (pedido del usuario 2026-10-03) + su `id` para
  // poder borrarla directo desde ahí (pedido del usuario 2026-10-15: "pone
  // un boton para borrar la emision de la liquidacion").
  const liquidacionesDelMes = useQuery({
    queryKey: ['liquidaciones', 'mes', mes],
    queryFn: () => api.get<{ id: string; propietarioId: string }[]>(`/liquidaciones/mes/${mes}`),
  });

  const eliminarPropietario = useMutation({
    mutationFn: (id: string) => api.delete(`/propietarios/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['propietarios'] });
      qc.invalidateQueries({ queryKey: ['propiedades'] });
    },
    onError: (err) => alert(err instanceof ApiError ? err.message : 'No se pudo eliminar el propietario.'),
  });

  // "✕ Eliminar liquidación" junto al badge "Emitido" — por si se emitió
  // por error (propietario o mes equivocado). El backend ya tenía
  // `DELETE /liquidaciones/:id` (usado desde el modal de "Imprimir
  // liquidación" para reemitir) pero no estaba expuesto acá todavía.
  const eliminarLiquidacion = useMutation({
    mutationFn: (liquidacionId: string) => api.delete(`/liquidaciones/${liquidacionId}`),
    onSuccess: (_data, liquidacionId) => {
      qc.invalidateQueries({ queryKey: ['liquidaciones', 'mes', mes] });
      // Misma invalidación que ya hace `LiquidacionModal` al emitir —
      // borrar deshace el movimiento de Caja (honorarios de
      // administración) que `generar()` había creado.
      qc.invalidateQueries({ queryKey: ['caja'] });
      qc.invalidateQueries({ queryKey: ['reportes'] });
      qc.invalidateQueries({ queryKey: ['avisos'] });
      qc.invalidateQueries({ queryKey: ['liquidacion-mes'] });
    },
    onError: (err) => alert(err instanceof ApiError ? err.message : 'No se pudo eliminar la liquidación.'),
  });

  function pedirEliminarLiquidacion(propietarioNombre: string, liquidacionId: string) {
    if (
      window.confirm(
        `¿Eliminar la liquidación de ${propietarioNombre} (${mesLabel(mes)})? Esto también deshace el ingreso de honorarios de administración que generó en Caja, si tenía. No toca los cobros/gastos reales usados para calcularla — se puede volver a liquidar el mes.`,
      )
    ) {
      eliminarLiquidacion.mutate(liquidacionId);
    }
  }

  function pedirEliminar(o: Propietario, cantidadPropiedades: number) {
    const avisoPropiedades =
      cantidadPropiedades > 0
        ? `\n\n${cantidadPropiedades} propiedad${cantidadPropiedades === 1 ? '' : 'es'} suya${cantidadPropiedades === 1 ? '' : 's'} quedará${cantidadPropiedades === 1 ? '' : 'n'} sin propietario asignado.`
        : '';
    const ok = window.confirm(
      `¿Eliminar a "${o.nombre}" de Propietarios y Liquidaciones? Esto borra también todo su historial de liquidaciones emitidas.${avisoPropiedades}`,
    );
    if (ok) eliminarPropietario.mutate(o.id);
  }

  if (propietarios.isLoading || propiedades.isLoading) {
    return (
      <>
        <PageHeader title="Propietarios y Liquidaciones" />
        <main>
          <div className="loadstate">Cargando…</div>
        </main>
      </>
    );
  }

  const estadoPorId = new Map((resumenMes.data?.filas ?? []).map((f) => [f.propiedadId, f.estado]));
  const liquidacionIdPorPropietario = new Map(
    (liquidacionesDelMes.data ?? []).map((l) => [l.propietarioId, l.id]),
  );
  const propiedadesPorPropietario = new Map<string, Propiedad[]>();
  for (const p of propiedades.data ?? []) {
    const lista = propiedadesPorPropietario.get(p.propietarioId) ?? [];
    lista.push(p);
    propiedadesPorPropietario.set(p.propietarioId, lista);
  }

  const lista = propietarios.data ?? [];

  return (
    <>
      <PageHeader
        title="Propietarios y Liquidaciones"
        chips={[{ label: `${lista.length} propietarios`, tone: 'green' }]}
      />
      <main>
        <SeccionGuia
          icono="◉"
          titulo="¿Qué podés hacer en Propietarios y Liquidaciones?"
          intro="Cada tarjeta agrupa a un propietario con todas sus propiedades y da acceso directo a liquidarle el mes."
          paginas={[
            [
              {
                titulo: 'Datos de contacto y propiedades',
                subtitulo:
                  'Cada tarjeta muestra teléfono, email y sus propiedades, con el estado de pago del mes elegido (Disponible, En venta, Pagado, No pagado).',
              },
              {
                titulo: 'Editar propietario',
                subtitulo: 'El botón "✎ Editar" corrige nombre, teléfono o email.',
                pasos: ['Hacé clic en "✎ Editar" en la tarjeta.', 'Corregí los datos y confirmá con "Guardar".'],
              },
              {
                titulo: 'Eliminar propietario',
                subtitulo:
                  'El botón "Eliminar" lo borra junto con todo su historial de liquidaciones; sus propiedades quedan sin propietario asignado.',
              },
              {
                titulo: 'Navegador de mes',
                subtitulo:
                  'Arriba de las tarjetas podés moverte a un mes pasado o futuro — cambia tanto el estado de pago de cada propiedad como el mes que se va a liquidar.',
              },
            ],
            [
              {
                titulo: 'Imprimir / emitir liquidación',
                subtitulo:
                  'El botón "▤ Imprimir liquidación de {mes}" calcula una vista previa editable con lo cobrado, los gastos absorbidos y los honorarios de administración ya descontados.',
                pasos: [
                  'Elegí el mes con el navegador de arriba (puede ser un mes futuro).',
                  'Ajustá los montos, agregá o quitá ítems y cargá el N° de cuenta/usuario si el servicio lo tiene.',
                  'Confirmá con "Emitir liquidación" para generarla y descontarla en Caja.',
                ],
              },
              {
                titulo: 'Comprobante',
                subtitulo: 'Una vez emitida, se puede imprimir o preparar para WhatsApp. El PDF se adjunta manualmente en cada chat.',
              },
              {
                titulo: 'Ítems con N° de cuenta propio',
                subtitulo:
                  'Cada renglón de "Cobrado" tiene su propio campo de N° de cuenta/usuario, separado del nombre del servicio.',
              },
            ],
          ]}
        />
        <div className="monthbar" style={{ marginBottom: 18 }}>
          <button className="navm" onClick={() => setMes(sumarMesesStr(mes, -1))} title="Mes anterior">
            ‹
          </button>
          <span className="mlabel">{mesLabel(mes)}</span>
          <button className="navm" onClick={() => setMes(sumarMesesStr(mes, 1))} title="Mes siguiente">
            ›
          </button>
          <button className="btn-sm" onClick={() => setMes(mesActualStr())}>
            Mes actual
          </button>
        </div>
        <div className="owners">
          {lista.map((o) => {
            const mias = propiedadesPorPropietario.get(o.id) ?? [];
            return (
              <div className="ownercard" key={o.id}>
                <div className="top">
                  <div className="avatar">{iniciales(o.nombre)}</div>
                  <div style={{ flex: '1 1 150px', minWidth: 150 }}>
                    <h4>{o.nombre}</h4>
                    <div className="contact">
                      ☎ {telefonosPropietario(o).join(' · ') || <span className="nodata">—</span>}
                      <br />
                      ✉{' '}
                      {o.email ? (
                        <a href={`mailto:${o.email}`}>{o.email}</a>
                      ) : (
                        <span className="nodata">—</span>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginLeft: 'auto', justifyContent: 'flex-end' }}>
                    {o.grandesActivos && <span className="tag-big" style={{ marginLeft: 0 }}>GRANDES ACTIVOS</span>}
                    <button className="btn-sm" onClick={() => setEditDe(o)}>
                      ✎ Editar
                    </button>
                    <button
                      className="btn-sm ghostred"
                      disabled={eliminarPropietario.isPending}
                      onClick={() => pedirEliminar(o, mias.length)}
                    >
                      Eliminar
                    </button>
                  </div>
                </div>
                <div className="props">
                  {mias.length === 0 && (
                    <div className="empty" style={{ padding: 16 }}>
                      Sin propiedades asociadas
                    </div>
                  )}
                  {mias.map((p) => {
                    let badge: { texto: string; clase: string };
                    if (p.modalidad === 'VENTA') badge = { texto: 'En Venta', clase: 'venta' };
                    else if (!p.inquilino) badge = { texto: 'Disponible', clase: 'disponible' };
                    else badge = ESTADO_LABEL[estadoPorId.get(p.id) ?? 'NO_CORRESPONDE'];
                    return (
                      <div className="oprop" key={p.id} style={{ cursor: 'default' }}>
                        <span className="nm">{p.nombre}</span>
                        <span className="mode">{p.modalidad === 'ALQUILER' ? 'alquiler' : 'venta'}</span>
                        {badge.clase ? (
                          <span className={`badge ${badge.clase}`}>{badge.texto}</span>
                        ) : (
                          <span style={{ color: 'var(--muted)' }}>—</span>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                  <button className="btn-invoice" style={{ marginTop: 0, flex: 1 }} onClick={() => setLiqDe(o)}>
                    ▤ Imprimir liquidación de {mesLabel(mes)}
                  </button>
                  {liquidacionIdPorPropietario.has(o.id) && (
                    <>
                      <span className="badge emitido" title={`Liquidación de ${mesLabel(mes)} ya emitida`}>
                        Emitido
                      </span>
                      <button
                        type="button"
                        className="btn-icon-sm eliminar"
                        title={`Eliminar liquidación de ${mesLabel(mes)}`}
                        disabled={eliminarLiquidacion.isPending}
                        onClick={() => pedirEliminarLiquidacion(o.nombre, liquidacionIdPorPropietario.get(o.id)!)}
                      >
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M18 6 6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
          {lista.length === 0 && <div className="empty">Sin propietarios cargados.</div>}
        </div>
      </main>

      {liqDe && <LiquidacionModal propietario={liqDe} mes={mes} onClose={() => setLiqDe(null)} />}
      {editDe && (
        <EditarPropietarioModal
          propietario={editDe}
          onClose={() => setEditDe(null)}
          onSaved={() => {
            setEditDe(null);
            qc.invalidateQueries({ queryKey: ['propietarios'] });
            qc.invalidateQueries({ queryKey: ['propiedades'] });
          }}
        />
      )}
    </>
  );
}

// Único lugar del admin donde se puede tocar nombre/teléfono/email de un
// Propietario (modelo aparte de Cliente, aunque todo propietario nuevo
// también se registre como Cliente — ver AgregarPropiedadPage) — antes no
// existía ningún formulario para esto, así que un teléfono cargado desde
// Clientes nunca llegaba a la ficha de la propiedad, que siempre lee de acá.
function EditarPropietarioModal({
  propietario,
  onClose,
  onSaved,
}: {
  propietario: Propietario;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [nombre, setNombre] = useState(propietario.nombre);
  const [telefonos, setTelefonos] = useState(() => telefonosPropietario(propietario));
  const [email, setEmail] = useState(propietario.email ?? '');
  const [error, setError] = useState<string | null>(null);

  const guardar = useMutation({
    mutationFn: () =>
      api.patch(`/propietarios/${propietario.id}`, {
        nombre: nombre.trim(),
        telefono: telefonos.find((telefono) => telefono.trim())?.trim() || null,
        telefonos: telefonos.map((telefono) => telefono.trim()).filter(Boolean),
        email: email.trim() || undefined,
      }),
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'No se pudo guardar el propietario.'),
  });

  return (
    <Modal open onClose={onClose} title={`Editar Propietario — ${propietario.nombre}`} width={460}>
      {error && <div className="errstate" style={{ marginBottom: 14 }}>{error}</div>}
      <div className="formgrid">
        <div className="fg full">
          <label>Nombre</label>
          <input value={nombre} onChange={(e) => setNombre(e.target.value)} />
        </div>
        <div className="fg full">
          <label>Teléfonos de contacto</label>
          <div className="telefono-lista">
            {telefonos.map((telefono, idx) => (
              <div className="telefono-row" key={idx}>
                <input
                  value={telefono}
                  onChange={(e) => setTelefonos((prev) => prev.map((actual, i) => (i === idx ? e.target.value : actual)))}
                  placeholder="Con código de país, ej. 5492494123456"
                />
                <button
                  type="button"
                  className="btn-sm ghostred"
                  title="Quitar teléfono"
                  onClick={() => setTelefonos((prev) => prev.filter((_, i) => i !== idx))}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <button type="button" className="btn-sm" onClick={() => setTelefonos((prev) => [...prev, ''])}>
            + Agregar teléfono
          </button>
        </div>
        <div className="fg">
          <label>Email</label>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Opcional" />
        </div>
      </div>
      <div className="btnrow">
        <button className="btn-ghost" onClick={onClose}>
          Cancelar
        </button>
        <button className="btn-dark" disabled={guardar.isPending || !nombre.trim()} onClick={() => guardar.mutate()}>
          Guardar
        </button>
      </div>
    </Modal>
  );
}

function LiquidacionModal({
  propietario,
  mes,
  onClose,
}: {
  propietario: Propietario;
  mes: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();

  const configuracion = useConfiguracion<Configuracion>();
  const cfg = configuracion.data;

  // Vista previa editable (§3.4) — igual criterio que Facturas: se calcula
  // todo (cobrado, gastos absorbidos, honorarios) pero no se persiste nada
  // hasta "Emitir liquidación". El usuario puede tocar los montos y agregar
  // ítems del lado "Cobrado" antes de confirmar; los gastos absorbidos no
  // son editables acá — siempre salen de Incidencias/Gastos reales.
  const preview = useQuery({
    queryKey: ['liquidacion-preview', propietario.id, mes],
    queryFn: () => api.get<DetallePreview[]>(`/liquidaciones/propietarios/${propietario.id}/${mes}/preview`),
  });

  // Si este mes ya se emitió una liquidación (p. ej. se reabre para
  // revisarla o reemitirla), "Servicios a descontar" tiene que precargarse
  // de ESA liquidación, no recalcularse de cero — antes siempre armaba la
  // lista heurística de abajo (servicios comunes a todas las propiedades,
  // con el monto vacío), así que reabrir el mismo mes perdía los montos y
  // N° de liquidación que ya se habían cargado a mano (bug reportado por el
  // usuario 2026-10-03). Mismo criterio que `facturaExistente` en
  // `FacturaModal` (PropiedadFichaDrawer.tsx).
  const liquidacionExistente = useQuery({
    queryKey: ['liquidacion-mes', propietario.id, mes],
    queryFn: () => api.get<Liquidacion | null>(`/liquidaciones/propietarios/${propietario.id}/${mes}`),
  });

  // "Servicios a descontar" de la última liquidación YA EMITIDA antes de
  // este mes (pedido del usuario 2026-10-16: "si yo borro de manera
  // manual esos servicios y pongo servicios de manera manual el mes que
  // viene aparezcan los servicios que puse de manera manual en vez de lo
  // que se calcula automaticamente") — si existe, se usa como base en vez
  // de la heurística de abajo, que ignoraba cualquier edición manual
  // (agregar un ítem suelto, borrar uno de los automáticos) hecha el mes
  // anterior. Independiente de `liquidacionExistente` (ese es ESTE mes, si
  // ya se emitió; este es el mes ANTERIOR más reciente que sí se emitió).
  const liquidacionAnterior = useQuery({
    queryKey: ['liquidacion-anterior', propietario.id, mes],
    queryFn: () =>
      api.get<{ ajustesServicios: Liquidacion['ajustesServicios'] } | null>(
        `/liquidaciones/propietarios/${propietario.id}/${mes}/ajustes-servicios-anterior`,
      ),
  });

  const [itemsPorPropiedad, setItemsPorPropiedad] = useState<Record<string, ItemEditable[]> | null>(null);
  const [ajustesServicios, setAjustesServicios] = useState<AjusteEditable[]>([]);

  useEffect(() => {
    // Espera a que los tres pedidos resuelvan antes de precargar nada: si
    // `preview` llega primero, no hay forma de saber todavía si hay que usar
    // la heurística, la liquidación ya emitida de este mes, o la del mes
    // anterior.
    if (!liquidacionExistente.isSuccess || !liquidacionAnterior.isSuccess) return;
    if (preview.data && itemsPorPropiedad === null) {
      const inicial: Record<string, ItemEditable[]> = {};
      for (const d of preview.data) {
        inicial[d.propiedadId] = d.items.map((it) => {
          // El N° de cuenta/usuario viene pegado a la descripción del
          // servicio (ver datosCuentaSuffix() en el backend) — se separa
          // para su propio input y se vuelve a unir al emitir (mismo
          // criterio que FacturaModal).
          const { base, cuenta } = splitDescripcionCuenta(it.descripcion);
          return {
            descripcion: base,
            cuenta,
            // Un ítem sin monto previo llega en 0 — se muestra vacío en vez
            // de "0" para que quede claro que falta cargarlo, no que valga
            // cero (mismo criterio que FacturaModal).
            monto: it.monto ? String(it.monto) : '',
            numeroLiquidacion: it.numeroLiquidacion ?? '',
          };
        });
      }
      setItemsPorPropiedad(inicial);

      if (liquidacionExistente.data) {
        // Ya hay una liquidación emitida este mes: se precarga tal cual
        // quedó guardada, con sus montos y N° de liquidación reales — no la
        // heurística de más abajo, que arranca siempre con el monto vacío.
        setAjustesServicios(
          liquidacionExistente.data.ajustesServicios.map((a) => ({
            descripcion: a.descripcion,
            monto: String(a.monto),
            numeroLiquidacion: a.numeroLiquidacion ?? '',
          })),
        );
      } else if (liquidacionAnterior.data && liquidacionAnterior.data.ajustesServicios.length > 0) {
        // Este mes todavía no tiene liquidación propia, pero hay una
        // anterior — se parte de SUS "Servicios a descontar" en vez de
        // recalcular con la heurística: si el mes pasado se borró un
        // servicio automático o se cargó uno a mano, eso es lo que el
        // usuario realmente quiere ver de nuevo, no lo que la heurística
        // detectaría hoy. El monto se mantiene (mismo criterio que
        // `itemsPredeterminados()` para los "ítems sueltos" de Factura) —
        // si la descripción corresponde a un servicio de `SERVICIOS_BASE`,
        // el `useEffect` de sincronización en vivo de más abajo lo va a
        // actualizar solo a la suma real apenas detecte los datos de este
        // mes; si es un ítem cargado a mano, queda tal cual hasta que el
        // usuario lo corrija.
        setAjustesServicios(
          liquidacionAnterior.data.ajustesServicios.map((a) => ({
            descripcion: a.descripcion,
            monto: String(a.monto),
            numeroLiquidacion: a.numeroLiquidacion ?? '',
          })),
        );
      } else {
        // Precarga de "Servicios a descontar" (pedido del usuario
        // 2026-09-19): solo los servicios que están en TODAS las
        // propiedades de esta liquidación, no alcanza con que los tenga
        // alguna — si una propiedad no factura "Usina" y otra sí, no se
        // agrega solo. El monto arranca vacío a propósito: acá va el total
        // combinado de TODAS las propiedades del propietario, incluidas las
        // que la inmobiliaria no administra en alquiler — precargarlo ya
        // con solo la suma de estas podría hacer que se emita incompleto si
        // el usuario no lo nota.
        const serviciosPorPropiedad = preview.data.map(
          (d) =>
            new Map(
              d.items
                .map((it) => ({ base: splitDescripcionCuenta(it.descripcion).base, numeroLiquidacion: it.numeroLiquidacion ?? '' }))
                .filter((it) => SERVICIOS_BASE.has(it.base))
                .map((it) => [it.base, it.numeroLiquidacion] as const),
            ),
        );
        const comunes =
          serviciosPorPropiedad.length > 0
            ? [...serviciosPorPropiedad[0].keys()].filter((s) => serviciosPorPropiedad.every((m) => m.has(s)))
            : [];
        setAjustesServicios(
          comunes.map((descripcion) => {
            // Si todas las propiedades cargaron el mismo N° de liquidación
            // para este servicio puntual, se precarga solo (pedido del
            // usuario 2026-09-19) — si alguna lo tiene distinto o vacío, se
            // deja en blanco para no adivinar.
            const numeros = serviciosPorPropiedad.map((m) => m.get(descripcion) ?? '');
            const mismoNumero = numeros[0] !== '' && numeros.every((n) => n === numeros[0]);
            return { descripcion, monto: '', numeroLiquidacion: mismoNumero ? numeros[0] : '' };
          }),
        );
      }
    }
    // Solo precarga la primera vez que llegan los datos; después el usuario
    // es dueño del estado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview.data, liquidacionExistente.isSuccess, liquidacionAnterior.isSuccess]);

  // Actualización en vivo de "Servicios a descontar" (pedido del usuario
  // 2026-10-03, ajustado 2026-10-16): mientras se edita el monto de un
  // servicio en cada propiedad, el monto del renglón de "Servicios a
  // descontar" con esa misma descripción se mantiene sincronizado con la
  // suma real de esas propiedades — así no hay que volver a sumar a mano
  // cada vez que se corrige un monto. "Común" acá es solo que el servicio
  // esté presente en TODAS las propiedades (mismo criterio que la
  // precarga de arriba) — YA NO exige que el N° de liquidación coincida
  // entre propiedades (pedido del usuario: "para los servicios... no es
  // necesario que el numero de liq sea el mismo para hacer la suma"; es
  // normal que cada propiedad tenga su propio N° de cuenta/liq para el
  // mismo servicio, p. ej. Usina). Esto también resuelve el reporte de
  // "el mes que le sigue no se guarda el campo que agregué": antes, si los
  // N° de liq no coincidían, el renglón se creaba (la precarga de arriba
  // nunca exigió esto) pero su monto quedaba vacío para siempre — ahora se
  // completa solo apenas hay datos, mes a mes. Solo toca renglones que ya
  // existen (no agrega ni borra ninguno) y solo cuando la suma da distinto
  // de 0 — si todavía no se cargó ningún monto, se deja el campo como esté
  // (vacío al precargar, o lo que el usuario haya tocado) en vez de
  // pisarlo con "0".
  useEffect(() => {
    if (!itemsPorPropiedad) return;
    const listas = Object.values(itemsPorPropiedad);
    if (listas.length === 0) return;
    const serviciosPorPropiedad = listas.map(
      (items) =>
        new Map(
          items
            .filter((it) => SERVICIOS_BASE.has(it.descripcion.trim()))
            .map((it) => [it.descripcion.trim(), { monto: Number(it.monto) || 0 }]),
        ),
    );
    const comunes = [...SERVICIOS_BASE].filter((base) => serviciosPorPropiedad.every((m) => m.has(base)));
    if (comunes.length === 0) return;
    setAjustesServicios((prev) => {
      let cambio = false;
      const siguiente = prev.map((a) => {
        const base = a.descripcion.trim();
        if (!comunes.includes(base)) return a;
        const total = serviciosPorPropiedad.reduce((acc, m) => acc + (m.get(base)?.monto ?? 0), 0);
        if (total === 0 || String(total) === a.monto) return a;
        cambio = true;
        return { ...a, monto: String(total) };
      });
      return cambio ? siguiente : prev;
    });
  }, [itemsPorPropiedad]);

  const generar = useMutation({
    mutationFn: () =>
      api.post<Liquidacion>(`/liquidaciones/propietarios/${propietario.id}/${mes}`, {
        detalle: (preview.data ?? []).map((d) => ({
          propiedadId: d.propiedadId,
          items: (itemsPorPropiedad?.[d.propiedadId] ?? [])
            .filter((it) => it.descripcion.trim())
            .map((it) => ({
              descripcion: combinarDescripcionCuenta(it.descripcion.trim(), it.cuenta),
              monto: Number(it.monto) || 0,
              numeroLiquidacion: it.numeroLiquidacion.trim() || undefined,
            })),
        })),
        ajustesServicios: ajustesServicios
          .filter((a) => a.descripcion.trim())
          .map((a) => ({
            descripcion: a.descripcion.trim(),
            monto: Number(a.monto) || 0,
            numeroLiquidacion: a.numeroLiquidacion.trim() || undefined,
          })),
      }),
    // Generar la liquidación crea un movimiento automático en Caja
    // (LIQUIDACION_PROPIETARIO) y puede aparecer en Avisos ("liquidación
    // lista para compartir") — sin esto, Caja y Avisos quedaban con datos
    // viejos hasta recargar la página.
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['caja'] });
      qc.invalidateQueries({ queryKey: ['reportes'] });
      qc.invalidateQueries({ queryKey: ['avisos'] });
      qc.invalidateQueries({ queryKey: ['liquidaciones', 'mes', mes] });
      qc.invalidateQueries({ queryKey: ['liquidacion-mes', propietario.id, mes] });
    },
  });

  const L = generar.data;
  const comprobanteRef = useRef<HTMLDivElement>(null);
  const [descargando, setDescargando] = useState(false);
  const [seleccionandoDestinatarios, setSeleccionandoDestinatarios] = useState(false);
  const [destinatariosSeleccionados, setDestinatariosSeleccionados] = useState(() =>
    telefonosPropietario(propietario).map(numeroWhatsapp).filter(Boolean),
  );
  const [preparandoWhatsapp, setPreparandoWhatsapp] = useState(false);
  const [pdfPreparado, setPdfPreparado] = useState(false);

  // "Imprimir" (§ pedido del usuario 2026-09-03) dejó de abrir el diálogo
  // nativo del navegador: `window.print()` deja el membrete propio pero el
  // navegador le suma SU PROPIO encabezado/pie (URL de la página, fecha,
  // "1/2") que no se puede sacar por CSS. Se descarga un PDF limpio con el
  // mismo generador que ya usa WhatsApp — el usuario lo abre e imprime ESE
  // archivo si necesita papel, sin el agregado del navegador.
  async function descargarPdf() {
    if (!L || !comprobanteRef.current) return;
    setDescargando(true);
    try {
      await guardarPdfComprobante(comprobanteRef.current, nombreArchivoComprobante(propietario.nombre, mes));
    } finally {
      setDescargando(false);
    }
  }

  function alternarDestinatario(numero: string) {
    setPdfPreparado(false);
    setDestinatariosSeleccionados((prev) =>
      prev.includes(numero) ? prev.filter((actual) => actual !== numero) : [...prev, numero],
    );
  }

  async function prepararWhatsapp() {
    if (!L || !comprobanteRef.current || destinatariosSeleccionados.length === 0) return;
    setPreparandoWhatsapp(true);
    try {
      await descargarPdfComprobante(comprobanteRef.current, nombreArchivoComprobante(propietario.nombre, mes));
      setPdfPreparado(true);
    } finally {
      setPreparandoWhatsapp(false);
    }
  }

  function actualizarItem(propiedadId: string, idx: number, campo: keyof ItemEditable, valor: string) {
    setItemsPorPropiedad((prev) => {
      if (!prev) return prev;
      return { ...prev, [propiedadId]: prev[propiedadId].map((it, i) => (i === idx ? { ...it, [campo]: valor } : it)) };
    });
  }
  function agregarItem(propiedadId: string) {
    setItemsPorPropiedad((prev) => {
      if (!prev) return prev;
      return { ...prev, [propiedadId]: [...prev[propiedadId], { descripcion: '', cuenta: '', monto: '', numeroLiquidacion: '' }] };
    });
  }
  function quitarItem(propiedadId: string, idx: number) {
    setItemsPorPropiedad((prev) => {
      if (!prev) return prev;
      return { ...prev, [propiedadId]: prev[propiedadId].filter((_, i) => i !== idx) };
    });
  }

  function actualizarAjuste(idx: number, campo: keyof AjusteEditable, valor: string) {
    setAjustesServicios((prev) => prev.map((a, i) => (i === idx ? { ...a, [campo]: valor } : a)));
  }
  function agregarAjuste() {
    setAjustesServicios((prev) => [
      ...prev,
      // El N° de liquidación de un servicio suele repetirse igual en todos
      // los del mismo mes (pedido del usuario 2026-09-19) — se precarga del
      // último renglón cargado para no tener que retipearlo cada vez.
      { descripcion: '', monto: '', numeroLiquidacion: prev[prev.length - 1]?.numeroLiquidacion ?? '' },
    ]);
  }
  function quitarAjuste(idx: number) {
    setAjustesServicios((prev) => prev.filter((_, i) => i !== idx));
  }

  // Mismo cálculo que `LiquidacionesService.calcularDetalle()` en el
  // backend, para que el total que se ve acá mientras se edita coincida con
  // el que va a quedar guardado al emitir. Los honorarios profesionales no
  // aplican a alquiler (solo a venta), así que acá solo se descuentan los
  // de administración.
  function honorariosDe(pct: number, items: ItemEditable[]) {
    // "startsWith" además del match exacto: si se editó el texto del ítem
    // (ej. "Alquiler (ajustado)"), no debe perderse el cálculo de honorarios.
    const alquiler = Number(
      items.find((it) => it.descripcion === 'Alquiler' || it.descripcion.startsWith('Alquiler ('))?.monto ?? 0,
    );
    return Math.round(alquiler * (pct / 100) * 100) / 100;
  }

  const sumaAlquileresEditable = (preview.data ?? []).reduce((acc, d) => {
    const items = itemsPorPropiedad?.[d.propiedadId] ?? [];
    return acc + items.reduce((s, it) => s + (Number(it.monto) || 0), 0);
  }, 0);
  const totalAjustesServicios = ajustesServicios.reduce((acc, a) => acc + (Number(a.monto) || 0), 0);
  const netoEditable =
    (preview.data ?? []).reduce((acc, d) => {
      const items = itemsPorPropiedad?.[d.propiedadId] ?? [];
      const cobrado = items.reduce((s, it) => s + (Number(it.monto) || 0), 0);
      return acc + (cobrado - d.gastosAbsorbidos - honorariosDe(d.porcentajeHonorariosAdministracion, items));
    }, 0) - totalAjustesServicios;

  return (
    <Modal open onClose={onClose} title={`Liquidación — ${propietario.nombre} (${mesLabel(mes)})`} width={620}>
      {(preview.isPending || liquidacionExistente.isPending || liquidacionAnterior.isPending) && (
        <div className="loadstate">Calculando liquidación…</div>
      )}
      {preview.isError && <div className="errstate">No se pudo calcular la liquidación.</div>}
      {generar.isError && (
        <div className="errstate">
          {generar.error instanceof ApiError ? generar.error.message : 'No se pudo emitir la liquidación.'}
        </div>
      )}

      {!L && preview.data && itemsPorPropiedad && (
        <>
          {preview.data.length === 0 && (
            <div className="okstate">
              <div className="big">▤</div>
              <h4>Sin movimientos en {mesLabel(mes)}</h4>
              <p>No hay cobros registrados para este propietario este mes.</p>
            </div>
          )}
          {preview.data.map((d) => {
            const items = itemsPorPropiedad[d.propiedadId] ?? [];
            const honorariosAdministracion = honorariosDe(d.porcentajeHonorariosAdministracion, items);
            return (
              <div key={d.propiedadId} style={{ marginBottom: 18 }}>
                <div className="fg full" style={{ marginBottom: 4 }}>
                  <label>{d.propiedadNombre} — Cobrado</label>
                </div>
                <div className="itemlist">
                  {items.map((it, idx) => (
                    <div className="itemrow" key={idx}>
                      <input
                        className="itemdesc"
                        value={it.descripcion}
                        onChange={(e) => actualizarItem(d.propiedadId, idx, 'descripcion', e.target.value)}
                        placeholder="Descripción"
                      />
                      {esServicioConCuenta(it.descripcion) ? (
                        <input
                          className="itemcuenta"
                          placeholder="N° cuenta / usuario"
                          title="N° de cuenta / usuario del servicio"
                          value={it.cuenta}
                          onChange={(e) => actualizarItem(d.propiedadId, idx, 'cuenta', e.target.value)}
                        />
                      ) : (
                        <div className="itemcuenta" />
                      )}
                      <input
                        className="itemmonto"
                        type="number"
                        step="0.01"
                        placeholder="0"
                        value={it.monto}
                        onChange={(e) => actualizarItem(d.propiedadId, idx, 'monto', e.target.value)}
                      />
                      <input
                        className="itemliq"
                        placeholder="Liq"
                        title="Número de liquidación"
                        value={it.numeroLiquidacion}
                        onChange={(e) =>
                          actualizarItem(d.propiedadId, idx, 'numeroLiquidacion', e.target.value.replace(/[^\d-]/g, ''))
                        }
                      />
                      <button className="btn-sm ghostred" onClick={() => quitarItem(d.propiedadId, idx)} title="Quitar ítem">
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
                <button className="btn-sm" style={{ marginTop: 8 }} onClick={() => agregarItem(d.propiedadId)}>
                  + Agregar item
                </button>

                {d.gastosDetalle.map((g, i) => (
                  <div className="liqline neg" key={i} style={{ marginTop: i === 0 ? 10 : 0 }}>
                    <span className="ld" style={{ paddingLeft: 16 }}>
                      ↳ {g.descripcion}
                    </span>
                    <span className="lv">− {formatMoney(g.monto)}</span>
                  </div>
                ))}
                {d.porcentajeHonorariosAdministracion > 0 && (
                  <div className="liqline neg">
                    <span className="ld">Honorarios de administración ({d.porcentajeHonorariosAdministracion}% del alquiler)</span>
                    <span className="lv">− {formatMoney(honorariosAdministracion)}</span>
                  </div>
                )}
              </div>
            );
          })}
          {preview.data.length > 0 && (
            <>
              <div className="liqline" style={{ marginTop: 4 }}>
                <span className="ld">Suma de alquileres (todas las propiedades)</span>
                <span className="lv">{formatMoney(sumaAlquileresEditable)}</span>
              </div>

              <div className="fg full" style={{ marginTop: 14, marginBottom: 4 }}>
                <label>Servicios a descontar (total de todas las propiedades, opcional)</label>
              </div>
              <div className="itemlist">
                {ajustesServicios.map((a, idx) => (
                  <div className="itemrow" key={idx}>
                    <input
                      className="itemdesc"
                      value={a.descripcion}
                      onChange={(e) => actualizarAjuste(idx, 'descripcion', e.target.value)}
                      placeholder="Ej: Obras Sanitarias (todas las propiedades)"
                    />
                    <input
                      className="itemmonto"
                      type="number"
                      step="0.01"
                      placeholder="0"
                      value={a.monto}
                      onChange={(e) => actualizarAjuste(idx, 'monto', e.target.value)}
                    />
                    <input
                      className="itemliq"
                      placeholder="Liq"
                      title="Número de liquidación"
                      value={a.numeroLiquidacion}
                      onChange={(e) => actualizarAjuste(idx, 'numeroLiquidacion', e.target.value.replace(/[^\d-]/g, ''))}
                    />
                    <button className="btn-sm ghostred" onClick={() => quitarAjuste(idx)} title="Quitar">
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <button className="btn-sm" style={{ marginTop: 8 }} onClick={agregarAjuste}>
                + Agregar servicio a descontar
              </button>

              <div className="liqline tot" style={{ marginTop: 14 }}>
                <span className="ld">Total a liquidar</span>
                <span className="lv" style={{ color: netoEditable >= 0 ? 'var(--green)' : 'var(--red)' }}>
                  {formatMoney(netoEditable)}
                </span>
              </div>
            </>
          )}
          <div className="btnrow noprint">
            <button className="btn-ghost" onClick={onClose}>
              Cancelar
            </button>
            <button
              className="btn-dark"
              disabled={generar.isPending || preview.data.length === 0}
              onClick={() => generar.mutate()}
            >
              Emitir liquidación
            </button>
          </div>
        </>
      )}

      {L && (
        <>
          <ComprobanteImpreso cfg={cfg} titulo="Liquidación de Alquiler" ref={comprobanteRef}>
            <LiquidacionComprobanteBody propietarioNombre={propietario.nombre} mesTexto={mesLabel(mes)} L={L} />
          </ComprobanteImpreso>
          {seleccionandoDestinatarios && (
            <div className="wsp-destinatarios noprint">
              <div className="fg full">
                <label>Destinatarios de WhatsApp</label>
                <div className="wsp-destinatarios-lista">
                  {telefonosPropietario(propietario).map((telefono) => {
                    const numero = numeroWhatsapp(telefono);
                    if (!numero) return null;
                    return (
                      <label className="wsp-destinatario" key={numero}>
                        <input
                          type="checkbox"
                          checked={destinatariosSeleccionados.includes(numero)}
                          onChange={() => alternarDestinatario(numero)}
                        />
                        <span>{telefono}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className="btnrow">
                <button
                  className="btn-dark"
                  disabled={preparandoWhatsapp || destinatariosSeleccionados.length === 0}
                  onClick={prepararWhatsapp}
                >
                  {preparandoWhatsapp ? 'Generando PDF…' : 'Preparar PDF para enviar'}
                </button>
                <button className="btn-ghost" onClick={() => setSeleccionandoDestinatarios(false)}>
                  Cerrar
                </button>
              </div>
              {pdfPreparado && (
                <div className="wsp-enlaces">
                  <div className="okstate">PDF descargado. Abrí cada chat y adjuntalo para completar el envío.</div>
                  {destinatariosSeleccionados.map((numero) => {
                    const texto = `Hola ${propietario.nombre}, te comparto la Liquidación N° ${L.numero} de ${mesLabel(mes)}. Te dejo el PDF descargado — adjuntalo acá mismo en el chat.`;
                    return (
                      <a
                        className="btn-sm"
                        href={`https://wa.me/${numero}?text=${encodeURIComponent(texto)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        key={numero}
                      >
                        Abrir chat · {numero}
                      </a>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          <div className="btnrow noprint">
            <button className="btn-ghost" onClick={onClose}>
              Cerrar
            </button>
            {telefonosPropietario(propietario).length > 0 && (
              <button className="btn-whatsapp" onClick={() => setSeleccionandoDestinatarios((prev) => !prev)}>
                📄 WhatsApp
              </button>
            )}
            <button className="btn-dark" disabled={descargando} onClick={descargarPdf}>
              {descargando ? 'Generando PDF…' : '⬇ Descargar PDF'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
