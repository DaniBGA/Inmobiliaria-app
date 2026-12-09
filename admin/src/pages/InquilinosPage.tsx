import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { AlquilarPropiedadModal, type PropiedadParaAlquilar } from '../components/AlquilarPropiedadModal';
import { PropiedadFichaDrawer, FacturaModal } from '../components/PropiedadFichaDrawer';
import { SeccionGuia } from '../components/SeccionGuia';
import { formatMoney, formatDate, mesActualStr, sumarMesesStr, mesLabel, estadoAumento } from '../lib/format';

interface Inquilino {
  nombre: string;
  telefono: string | null;
  telefonos?: string[];
  email: string | null;
}

interface Pago {
  id: string;
  monto: string;
  fecha: string;
  medio: string;
}

interface FilaCobro {
  propiedadId: string;
  propiedadNombre: string;
  inquilino: Inquilino | null;
  esperado: number | null;
  cobrado: number;
  pendiente: number;
  estado: 'PAGADO' | 'PENDIENTE' | 'IMPAGO' | 'IMPAGO_CON_MORA' | 'NO_CORRESPONDE';
  // Independiente de `estado` (que es sobre el COBRO): si ya se emitió la
  // factura de este mes (pedido del usuario 2026-10-03, badge "Emitido").
  facturaEmitida: boolean;
  // Cartel de alerta de aumento al lado de ESPERADO (pedido del usuario
  // 2026-10-15) — misma fecha que ya calcula `PropiedadesService.
  // proximoAumento()` para la ficha individual y Avisos.
  proximoAumento: string | null;
  pagos: Pago[];
}

interface ResumenMes {
  mes: string;
  totales: { esperado: number; cobrado: number; pendiente: number };
  filas: FilaCobro[];
}

interface KpisInquilinos {
  inquilinosActivos: number;
  alDia: number;
  conDeuda: number;
  deudaTotalAcumulada: number;
}

const ESTADO_LABEL: Record<FilaCobro['estado'], { texto: string; clase: string }> = {
  PAGADO: { texto: 'Pagado', clase: 'pagado' },
  PENDIENTE: { texto: 'Pendiente', clase: 'pendiente' },
  IMPAGO: { texto: 'Impago', clase: 'impago' },
  // Mes en curso, ya pasado el día de vencimiento y todavía sin cobrarse
  // del todo (pedido del usuario 2026-09-03) — distinto de "Impago" (ese
  // sigue siendo solo para meses ya cerrados).
  IMPAGO_CON_MORA: { texto: 'Impago con mora', clase: 'impago-mora' },
  NO_CORRESPONDE: { texto: '—', clase: '' },
};

const MEDIOS = [
  { value: 'TRANSFERENCIA', label: 'Transferencia' },
  { value: 'EFECTIVO', label: 'Efectivo' },
  { value: 'CHEQUE', label: 'Cheque' },
  { value: 'OTRO', label: 'Otro' },
];

interface PropiedadDb extends PropiedadParaAlquilar {
  tipo: string;
  inquilino: { nombre: string; telefono: string | null; telefonos?: string[]; email: string | null } | null;
  montoAlquilerVigente: string | number | null;
  historialAumentos: { monto: string | number }[];
  alquilerPublicado: boolean;
  propietario: { nombre: string } | null;
  honorariosAdministracion: boolean;
  honorariosAdministracionPorcentaje: string | number | null;
  contratoInicio: string | null;
  contratoFin: string | null;
  indice: 'IPC' | 'ICL' | null;
  frecuenciaAumentoMeses: number | null;
  // Cartel de alerta de aumento junto al precio (pedido del usuario
  // 2026-10-15) — ver comentario en `FilaCobro.proximoAumento`.
  proximoAumento: string | null;
}

// Mismos períodos que ofrece `AgregarPropiedadPage.tsx`/`AlquilarPropiedadModal.tsx`
// al cargar el contrato — acá solo para mostrar la etiqueta en la tarjeta.
const FREQ_LABEL: Record<number, string> = { 1: 'mensual', 3: 'trimestral', 6: 'semestral', 12: 'anual' };

const TIPO_LABEL: Record<string, string> = {
  CASA: 'Casa',
  DEPARTAMENTO: 'Departamento',
  DUPLEX: 'Dúplex',
  QUINTA: 'Quinta',
  LOTE: 'Lote',
  CAMPO: 'Campo',
  GALPON: 'Galpón',
  LOCAL_OFICINA: 'Local/Oficina',
  CABANIAS_HOTELES_OTROS: 'Cabañas/Hoteles/Otros',
  FONDO_DE_COMERCIO: 'Fondo de comercio',
  COCHERAS: 'Cocheras',
};

export function InquilinosPage() {
  const [mes, setMes] = useState(mesActualStr());
  const [busqueda, setBusqueda] = useState('');
  const [modalFila, setModalFila] = useState<FilaCobro | null>(null);
  const [facturaDe, setFacturaDe] = useState<FilaCobro | null>(null);
  // "Ver factura" (pedido del usuario 2026-10-15, botón 👁 al lado del badge
  // "Emitido") — modal aparte de `facturaDe` porque abre `FacturaModal` en
  // modo `soloVer` (comprobante directo, nunca el formulario de edición).
  const [verFacturaDe, setVerFacturaDe] = useState<FilaCobro | null>(null);
  const [alquilarModal, setAlquilarModal] = useState(false);
  const [fichaId, setFichaId] = useState<string | null>(null);
  const qc = useQueryClient();

  const kpis = useQuery({
    queryKey: ['cobros', 'kpis'],
    queryFn: () => api.get<KpisInquilinos>('/cobros/kpis'),
  });
  const resumen = useQuery({
    queryKey: ['cobros', 'mes', mes],
    queryFn: () => api.get<ResumenMes>(`/cobros/mes/${mes}`),
  });
  const propiedades = useQuery({
    queryKey: ['propiedades'],
    queryFn: () => api.get<PropiedadDb[]>('/propiedades'),
  });
  function invalidarTodo() {
    qc.invalidateQueries({ queryKey: ['cobros'] });
    // Un pago cambia la deuda del inquilino, que es justamente lo que
    // "Avisos" usa para armar los reclamos de deuda.
    qc.invalidateQueries({ queryKey: ['avisos'] });
  }

  // Botón "✕ Eliminar factura" al lado del badge "Emitido" (pedido del
  // usuario 2026-10-15) — por si se emitió por error. `mes` siempre es el
  // elegido en el navegador de arriba, que es justo el que tiene el badge.
  const eliminarFactura = useMutation({
    mutationFn: (propiedadId: string) => api.delete(`/facturacion/propiedades/${propiedadId}/facturas/${mes}`),
    onSuccess: (_data, propiedadId) => {
      invalidarTodo();
      // "Emitir factura"/"Ver factura" de esta propiedad+mes quedan
      // cacheadas como "ya existe" — sin esto, reabrir cualquiera de las
      // dos modales serviría ese dato viejo un instante.
      qc.invalidateQueries({ queryKey: ['factura-mes', propiedadId] });
      // La liquidación del propietario (si todavía no se emitió) recalcula
      // sus ítems predeterminados a partir de la factura — su vista previa
      // también queda vieja.
      qc.invalidateQueries({ queryKey: ['liquidacion-preview'] });
    },
    onError: (err) => alert(err instanceof ApiError ? err.message : 'No se pudo eliminar la factura.'),
  });

  function pedirEliminarFactura(f: FilaCobro) {
    if (
      window.confirm(
        `¿Eliminar la factura de ${f.propiedadNombre} (${mesLabel(mes)})? Esto no borra los pagos ya registrados ese mes — se puede volver a emitir después.`,
      )
    ) {
      eliminarFactura.mutate(f.propiedadId);
    }
  }

  // Toda la cartera de alquiler (ocupada y vacante) vive acá — Ventas y
  // Carteles solo lista modalidad VENTA. Se muestra con el mismo estilo de
  // tarjeta ("salecard") que usa Ventas y Carteles para su grilla.
  const alquileres = (propiedades.data ?? []).filter((p) => p.modalidad === 'ALQUILER');

  // Mostrar toda fila con algún monto calculado (incluso <= 0, p. ej. si un
  // descuento/saldo a favor dejó el total en 0 o negativo), factura emitida
  // o pago registrado — antes `(f.esperado ?? 0) > 0` ocultaba la fila entera
  // cuando una factura cerraba en <= 0, dejando inalcanzables Ver/Eliminar
  // factura aunque `totales.esperado` en el encabezado igual la sumaba. Solo
  // quedan afuera las filas `NO_CORRESPONDE` (`esperado == null`, previas al
  // contrato/`alDiaDesde` o sin alquiler vigente) sin factura ni cobros.
  const filasVisibles = (resumen.data?.filas ?? []).filter(
    (f) => f.esperado != null || f.facturaEmitida || f.cobrado > 0,
  );
  const progreso = resumen.data && resumen.data.totales.esperado > 0
    ? Math.round((resumen.data.totales.cobrado / resumen.data.totales.esperado) * 100)
    : 0;

  const q = busqueda.toLowerCase();
  const alquileresVisibles = alquileres.filter((p) => {
    if (!q) return true;
    return [p.nombre, p.direccion, p.inquilino?.nombre, p.inquilino?.email, p.propietario?.nombre]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  const propiedadFacturaDe = facturaDe ? (propiedades.data ?? []).find((p) => p.id === facturaDe.propiedadId) : undefined;
  const propiedadVerFacturaDe = verFacturaDe
    ? (propiedades.data ?? []).find((p) => p.id === verFacturaDe.propiedadId)
    : undefined;

  return (
    <>
      <PageHeader title="Inquilinos y Cobros" />
      <main>
        <SeccionGuia
          icono="◐"
          titulo="¿Qué podés hacer en Inquilinos y Cobros?"
          intro="Acá vive toda la cartera de alquiler (ocupada y vacante) junto con el registro de cobros mes a mes."
          paginas={[
            [
              {
                titulo: 'Agregar inquilino',
                subtitulo:
                  'El botón "+ Agregar inquilino" toma una propiedad de alquiler libre y le carga el contrato y los datos del nuevo inquilino.',
              },
              {
                titulo: 'Ficha de la propiedad',
                subtitulo:
                  'Un clic en cualquier tarjeta abre el detalle completo: propietario, inquilino, historial y próximos aumentos, y las cuentas de los servicios (luz, agua, gas).',
              },
              {
                titulo: 'Publicada / Sin publicar y Vacante',
                subtitulo:
                  'Cada tarjeta muestra si la propiedad está visible en la web y si tiene o no inquilino, de un vistazo.',
              },
            ],
            [
              {
                titulo: 'Registro de pagos',
                subtitulo: 'Cargá o editá el pago del inquilino para el mes elegido con "Registrar pago".',
                pasos: [
                  'Movete al mes que corresponda con el navegador ‹ mes › (podés ir a un mes pasado o futuro).',
                  'Hacé clic en "Registrar pago" (o "Editar" si ya tiene uno cargado) en la fila del inquilino.',
                ],
              },
              {
                titulo: 'Emitir facturas futuras',
                subtitulo:
                  'Con "📄 Emitir factura" emitís la factura de ese mismo mes, aunque todavía no haya llegado.',
              },
              {
                titulo: 'Reflejo automático en Liquidaciones',
                subtitulo:
                  'La factura emitida aparece sola en la liquidación de ese mes al propietario, en "Propietarios y Liquidaciones".',
              },
            ],
          ]}
        />
        <div className="kpis">
          <div className="kpi">
            <div className="lbl">Inquilinos activos</div>
            <div className="val">{String(kpis.data?.inquilinosActivos ?? 0).padStart(2, '0')}</div>
          </div>
          <div className="kpi">
            <div className="lbl">Al día</div>
            <div className="val">{String(kpis.data?.alDia ?? 0).padStart(2, '0')}</div>
          </div>
          <div className={`kpi${(kpis.data?.conDeuda ?? 0) > 0 ? ' alert' : ''}`}>
            <div className="lbl">Con deuda</div>
            <div className="val">{String(kpis.data?.conDeuda ?? 0).padStart(2, '0')}</div>
          </div>
          <div className="kpi">
            <div className="lbl">Deuda total</div>
            <div className="val">{formatMoney(kpis.data?.deudaTotalAcumulada ?? 0)}</div>
            <div className="hint">acumulada de todos los meses</div>
          </div>
        </div>

        <div className="secttl">COBROS DEL MES</div>
        <div className="tablewrap" style={{ marginBottom: 26 }}>
          <div className="monthbar">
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
            <span className="spacer"></span>
            <div className="sum">
              <div>
                <b>ESPERADO</b>
                <span>{formatMoney(resumen.data?.totales.esperado ?? 0)}</span>
              </div>
              <div>
                <b>COBRADO</b>
                <span className="ok">{formatMoney(resumen.data?.totales.cobrado ?? 0)}</span>
              </div>
              <div>
                <b>PENDIENTE</b>
                <span className="bad">{formatMoney(resumen.data?.totales.pendiente ?? 0)}</span>
              </div>
            </div>
          </div>
          <div className="progwrap">
            <i style={{ width: `${progreso}%` }}></i>
          </div>
          <table>
            <thead>
              <tr>
                <th>PROPIEDAD</th>
                <th>INQUILINO</th>
                <th style={{ textAlign: 'right' }}>ESPERADO</th>
                <th style={{ textAlign: 'right' }}>COBRADO</th>
                <th>ESTADO DE PAGO</th>
                <th style={{ textAlign: 'right' }}>ACCIÓN</th>
              </tr>
            </thead>
            <tbody>
              {resumen.isLoading && (
                <tr>
                  <td colSpan={6} className="empty">Cargando…</td>
                </tr>
              )}
              {!resumen.isLoading && filasVisibles.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty">No hay alquileres activos en este período.</td>
                </tr>
              )}
              {filasVisibles.map((f) => {
                const ultimoPago = f.pagos[f.pagos.length - 1];
                const { texto, clase } = ESTADO_LABEL[f.estado];
                const aumento = estadoAumento(f.proximoAumento, mes);
                return (
                  <tr key={f.propiedadId}>
                    <td>
                      <div className="pname">{f.propiedadNombre}</div>
                    </td>
                    <td>{f.inquilino?.nombre ?? <span style={{ color: 'var(--muted)' }}>—</span>}</td>
                    <td style={{ textAlign: 'right' }}>
                      {/* Columna, no fila: el monto siempre queda en su propia
                          línea pegado a la derecha, con el mismo borde derecho
                          que las filas sin cartel — si el cartel se pusiera al
                          lado (fila), el monto se corría hacia la izquierda y
                          dejaba de alinear con el resto de la columna ESPERADO
                          (pedido del usuario 2026-10-15, reportado con
                          captura). El cartel va debajo, también a la derecha. */}
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                        <span className="money" style={f.esperado == null ? { color: 'var(--muted)' } : undefined}>
                          {f.esperado != null ? formatMoney(f.esperado) : '—'}
                        </span>
                        {aumento && (
                          <span
                            className="badge aumento"
                            title={`Corresponde aplicar el aumento de alquiler este mes (${formatDate(f.proximoAumento)})`}
                          >
                            Aplicar aumento
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="paycell" style={{ alignItems: 'flex-end' }}>
                        <span className="money" style={f.cobrado ? undefined : { color: 'var(--muted)' }}>
                          {f.cobrado ? formatMoney(f.cobrado) : '—'}
                        </span>
                        {ultimoPago && (
                          <span className="pdate">
                            {formatDate(ultimoPago.fecha)} · {ultimoPago.medio}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        {clase ? <span className={`badge ${clase}`}><span className="dot"></span>{texto}</span> : '—'}
                        {f.facturaEmitida && (
                          <>
                            <span className="badge emitido" title={`Factura de ${mesLabel(mes)} ya emitida`}>
                              Emitido
                            </span>
                            <button
                              type="button"
                              className="btn-icon-sm ver"
                              title={`Ver factura de ${mesLabel(mes)}`}
                              onClick={() => setVerFacturaDe(f)}
                            >
                              {/* SVG en vez de emoji (pedido del usuario 2026-10-15,
                                  "los botones se ven raros estan desalineados"): el
                                  glyph 👁 trae su propia métrica de alto/ascenso que
                                  lo corre del centro dentro de un círculo de 26px —
                                  un SVG con viewBox propio se centra exacto con
                                  align-items/justify-content, sin depender de la
                                  fuente del sistema. */}
                              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7Z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className="btn-icon-sm eliminar"
                              title={`Eliminar factura de ${mesLabel(mes)}`}
                              disabled={eliminarFactura.isPending}
                              onClick={() => pedirEliminarFactura(f)}
                            >
                              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M18 6 6 18M6 6l12 12" />
                              </svg>
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                        {f.inquilino && (
                          <button className="btn-sm" title={`Emitir factura de ${mesLabel(mes)}`} onClick={() => setFacturaDe(f)}>
                            📄 Emitir factura
                          </button>
                        )}
                        <button
                          className={`btn-sm${f.pagos.length ? '' : ' solid'}`}
                          onClick={() => setModalFila(f)}
                        >
                          {f.pagos.length ? 'Editar' : 'Registrar pago'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="secttl" style={{ marginTop: 26 }}>PROPIEDADES EN ALQUILER</div>
        <div className="tablewrap" style={{ marginBottom: 22 }}>
          <div className="searchbar" style={{ justifyContent: 'space-between' }}>
            <input
              type="text"
              placeholder="Buscar por propiedad, inquilino, propietario o email…"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
            />
            <button className="btn-sm solid" onClick={() => setAlquilarModal(true)}>
              + Agregar inquilino
            </button>
          </div>
        </div>
        <div className="salegrid">
          {alquileresVisibles.length === 0 && (
            <div className="empty" style={{ gridColumn: '1/-1' }}>
              {alquileres.length === 0 ? 'No hay propiedades de alquiler cargadas.' : 'Sin propiedades que coincidan con la búsqueda.'}
            </div>
          )}
          {alquileresVisibles.map((p) => {
            const ocupada = !!p.inquilino;
            // Último renglón del historial, no `montoAlquilerVigente` (§
            // pedido del usuario 2026-09-30: ver comentario en
            // PropiedadesService.findAll()).
            const montoActual = p.historialAumentos[0]?.monto ?? p.montoAlquilerVigente;
            const aumento = estadoAumento(p.proximoAumento);
            return (
              <div
                className="salecard"
                key={p.id}
                style={{ cursor: 'pointer' }}
                title="Clic para ver la ficha de la propiedad"
                onClick={() => setFichaId(p.id)}
              >
                <div className="shead">
                  <div className="stop">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <h4>{p.nombre}</h4>
                      <div className="saddr">
                        {p.direccion} · {TIPO_LABEL[p.tipo] ?? p.tipo}
                      </div>
                    </div>
                    <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
                      <span className={`badge ${p.inquilino ? 'alquilada' : 'sin_alquilar'}`}>
                        {p.inquilino ? 'Alquilada' : 'Sin alquilar'}
                      </span>
                      <span className={`badge ${p.alquilerPublicado ? 'publicada' : 'pausada'}`}>
                        {p.alquilerPublicado ? 'Publicada' : 'Sin publicar'}
                      </span>
                    </span>
                  </div>
                  <div className="sprice" style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span>
                      {montoActual != null ? formatMoney(montoActual) : 'Consultar'}
                      <small>ARS/mes</small>
                    </span>
                    {aumento && (
                      <span
                        className="badge aumento"
                        style={{ fontFamily: 'var(--sans)' }}
                        title={`Corresponde aplicar el aumento de alquiler este mes (${formatDate(p.proximoAumento)})`}
                      >
                        Aplicar aumento
                      </span>
                    )}
                  </div>
                </div>
                <div className="sbody">
                  <div className="srow">
                    <span>Inquilino</span>
                    <b>
                      {ocupada ? (
                        p.inquilino!.nombre
                      ) : (
                        <span style={{ color: 'var(--muted)', fontWeight: 600 }}>sin inquilino</span>
                      )}
                    </b>
                  </div>
                  <div className="srow">
                    <span>Inicio de contrato</span>
                    <b>{formatDate(p.contratoInicio)}</b>
                  </div>
                  <div className="srow">
                    <span>Fin de contrato</span>
                    <b>{formatDate(p.contratoFin)}</b>
                  </div>
                  <div className="srow">
                    <span>Frecuencia / Índice</span>
                    <b>
                      {p.frecuenciaAumentoMeses && p.indice
                        ? `${FREQ_LABEL[p.frecuenciaAumentoMeses] ?? `${p.frecuenciaAumentoMeses} meses`} · ${p.indice}`
                        : '—'}
                    </b>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </main>

      {modalFila && (
        <PagoModal
          fila={modalFila}
          mes={mes}
          onClose={() => setModalFila(null)}
          onSaved={() => {
            setModalFila(null);
            invalidarTodo();
          }}
        />
      )}
      {alquilarModal && (
        <AlquilarPropiedadModal
          propiedades={(propiedades.data ?? []).filter((p) => p.modalidad === 'ALQUILER' && !p.inquilino)}
          onClose={() => setAlquilarModal(false)}
          onSaved={() => setAlquilarModal(false)}
        />
      )}
      {fichaId && <PropiedadFichaDrawer propiedadId={fichaId} onClose={() => setFichaId(null)} />}
      {facturaDe && (
        <FacturaModal
          propiedadId={facturaDe.propiedadId}
          propiedadNombre={facturaDe.propiedadNombre}
          direccion={propiedadFacturaDe?.direccion}
          contratoInicio={propiedadFacturaDe?.contratoInicio}
          contratoFin={propiedadFacturaDe?.contratoFin}
          inquilino={facturaDe.inquilino}
          honorariosAdministracionActual={propiedadFacturaDe?.honorariosAdministracion ?? false}
          honorariosAdministracionPorcentajeActual={propiedadFacturaDe?.honorariosAdministracionPorcentaje ?? null}
          mes={mes}
          onClose={() => setFacturaDe(null)}
        />
      )}
      {verFacturaDe && (
        <FacturaModal
          soloVer
          propiedadId={verFacturaDe.propiedadId}
          propiedadNombre={verFacturaDe.propiedadNombre}
          direccion={propiedadVerFacturaDe?.direccion}
          contratoInicio={propiedadVerFacturaDe?.contratoInicio}
          contratoFin={propiedadVerFacturaDe?.contratoFin}
          inquilino={verFacturaDe.inquilino}
          honorariosAdministracionActual={propiedadVerFacturaDe?.honorariosAdministracion ?? false}
          honorariosAdministracionPorcentajeActual={propiedadVerFacturaDe?.honorariosAdministracionPorcentaje ?? null}
          mes={mes}
          onClose={() => setVerFacturaDe(null)}
        />
      )}
    </>
  );
}

function PagoModal({
  fila,
  mes,
  onClose,
  onSaved,
}: {
  fila: FilaCobro;
  mes: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const pagoExistente = fila.pagos[fila.pagos.length - 1];
  const [monto, setMonto] = useState(String(pagoExistente?.monto ?? fila.esperado ?? ''));
  const [fecha, setFecha] = useState(pagoExistente?.fecha.slice(0, 10) ?? new Date().toISOString().slice(0, 10));
  const [medio, setMedio] = useState(pagoExistente?.medio ?? 'TRANSFERENCIA');
  const [comprobante, setComprobante] = useState('');
  const [observaciones, setObservaciones] = useState('');
  const [error, setError] = useState<string | null>(null);

  const guardar = useMutation({
    mutationFn: () => {
      if (pagoExistente) {
        return api.patch(`/cobros/pagos/${pagoExistente.id}`, {
          monto: Number(monto),
          fecha,
          medio,
          comprobante: comprobante || undefined,
          observaciones: observaciones || undefined,
        });
      }
      return api.post(`/cobros/propiedades/${fila.propiedadId}/pagos`, {
        mes,
        monto: Number(monto),
        fecha,
        medio,
        comprobante: comprobante || undefined,
        observaciones: observaciones || undefined,
      });
    },
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'No se pudo guardar el pago.'),
  });

  const anular = useMutation({
    mutationFn: () => api.post(`/cobros/pagos/${pagoExistente!.id}/anular`),
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'No se pudo anular el pago.'),
  });

  return (
    <Modal open onClose={onClose} title={`${pagoExistente ? 'Editar Pago' : 'Registrar Pago'} — ${fila.propiedadNombre}`}>
      {error && <div className="errstate" style={{ marginBottom: 14 }}>{error}</div>}
      <div className="formgrid">
        <div
          className="fg full"
          style={{ background: 'var(--bg)', border: '1px solid var(--border2)', borderRadius: 12, padding: '14px 16px' }}
        >
          <label style={{ marginBottom: 2 }}>Monto esperado del mes</label>
          <span className="money" style={{ fontSize: 20 }}>
            {formatMoney(fila.esperado ?? 0)}
          </span>
        </div>
        <div className="fg">
          <label>Monto cobrado ($)</label>
          <input type="number" min={0} step="0.01" value={monto} onChange={(e) => setMonto(e.target.value)} />
        </div>
        <div className="fg">
          <label>Fecha de cobro</label>
          <input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} />
        </div>
        <div className="fg">
          <label>Medio de pago</label>
          <select value={medio} onChange={(e) => setMedio(e.target.value)}>
            {MEDIOS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <div className="fg">
          <label>Comprobante / N° op.</label>
          <input placeholder="Opcional" value={comprobante} onChange={(e) => setComprobante(e.target.value)} />
        </div>
        <div className="fg full">
          <label>Observaciones</label>
          <input placeholder="Opcional" value={observaciones} onChange={(e) => setObservaciones(e.target.value)} />
        </div>
      </div>
      <div className="btnrow">
        {pagoExistente && (
          <button
            className="btn-sm ghostred"
            style={{ marginRight: 'auto' }}
            disabled={anular.isPending}
            onClick={() => anular.mutate()}
          >
            Anular pago
          </button>
        )}
        <button className="btn-ghost" onClick={onClose}>
          Cancelar
        </button>
        <button className="btn-dark" disabled={guardar.isPending} onClick={() => guardar.mutate()}>
          Guardar Pago
        </button>
      </div>
    </Modal>
  );
}
