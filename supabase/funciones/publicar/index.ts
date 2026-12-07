// ═══════════════════════════════════════════════════════════
//  LA PIZARRA · publicar
//  Habla con Meta para publicar en las redes de IBERO Tijuana.
//
//  POR QUÉ ESTO CORRE EN EL SERVIDOR Y NO EN EL NAVEGADOR
//  El token de Meta puede publicar ante 42 mil personas. La página
//  de La Pizarra es estática y pública: cualquiera puede leer su
//  código. Un token ahí sería una llave tirada en la banqueta.
//  Aquí vive como variable de entorno y nunca sale hacia el cliente.
//
//  LA REGLA QUE NO SE ROMPE
//  Cada petición se comprueba DE NUEVO contra la base: quién llama,
//  qué rol tiene, y si la pieza está aprobada. No se confía en nada
//  que venga del navegador — publicar no se deshace.
// ═══════════════════════════════════════════════════════════

const URL_BASE = Deno.env.get('SUPABASE_URL')!;
const LLAVE_ADMIN = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const TOKEN_IG = Deno.env.get('META_TOKEN_IG') || '';
const TOKEN_FB = Deno.env.get('META_TOKEN_FB') || '';

const IG = 'https://graph.instagram.com';
const FB = 'https://graph.facebook.com';

/* Quien llama a la tanda automatica no es una persona: es el reloj
   de la base. No tiene sesion, asi que se identifica con esto. */
const SECRETO_RELOJ = Deno.env.get('CRON_SECRETO') || '';

const ZONA = 'America/Tijuana';

/* LA HORA, SIN CUENTAS DE HUSOS

   Las piezas dicen "13 de agosto, 17:00" en hora de Tijuana. El
   servidor piensa en UTC y ademas hay horario de verano. Restar
   horas a mano es donde esto se rompe siempre, y se rompe en
   silencio: el post sale bien, pero una hora antes.

   En vez de calcular, se le pide a la maquina la hora de Tijuana ya
   formateada igual que como la guardamos, y se comparan como texto.
   Con ceros a la izquierda, el orden alfabetico ES el orden
   cronologico. */
function ahoraEnTijuana() {
  const f = new Intl.DateTimeFormat('sv-SE', {
    timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date());
  return f.replace(' ', 'T').slice(0, 16);   // 2026-08-13T17:00
}

function leMomento(p: any) {
  if (!p.fecha || !p.hora) return null;
  return `${p.fecha}T${String(p.hora).slice(0, 5)}`;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  // 'apikey' TIENE que ir: el cliente la manda siempre y sin ella el
  // navegador tumba la petición en el preflight con un 'Failed to
  // fetch' que no explica nada.
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function responder(cuerpo: unknown, estado = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status: estado,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

/* Quién llama, comprobado contra la base y no contra lo que dice. */
async function quienLlama(peticion: Request) {
  const token = (peticion.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new Error('Sin sesión.');

  const u = await fetch(URL_BASE + '/auth/v1/user', {
    headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + token },
  });
  if (!u.ok) throw new Error('Sesión no válida.');
  const usuario = await u.json();

  const p = await fetch(
    `${URL_BASE}/rest/v1/perfiles?id=eq.${usuario.id}&select=nombre,rol`, {
      headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN },
    });
  const perfiles = await p.json();
  if (!perfiles?.length) throw new Error('Sin perfil en el sistema.');

  return { id: usuario.id, nombre: perfiles[0].nombre, rol: perfiles[0].rol };
}

/* Los errores de Meta vienen anidados y en inglés. Se desenredan
   aquí para que en la pantalla salga algo que se pueda leer. */
async function aMeta(url: string) {
  const r = await fetch(url);
  const texto = await r.text();
  let d: any = null;
  try { d = texto ? JSON.parse(texto) : null; } catch { d = texto; }
  if (!r.ok || d?.error) {
    const e = d?.error || {};
    /* Meta manda un titulo corto y un detalle, pensados para ir
       juntos. Pero en los errores tecnicos los dos traen casi el
       mismo texto, y pegarlos deja un parrafo que se repite a si
       mismo. Se pega el titulo SOLO si es corto de verdad -- o sea,
       si parece un rotulo y no otra copia del mensaje. */
    const cuerpo = String(e.error_user_msg || e.message || '').trim();
    const titulo = String(e.error_user_title || '').trim();
    const texto = (cuerpo && titulo && titulo.length <= 60 && !cuerpo.startsWith(titulo))
      ? `${titulo}: ${cuerpo}` : (cuerpo || titulo);
    throw new Error(texto || `Meta respondió ${r.status}`);
  }
  return d;
}

/* Cuanto le queda de vida a una llave. Los tokens de Meta caducan
   y el dia que dejen de servir no queremos enterarnos con un post a
   medio publicar. Si Meta no lo dice, se calla en vez de inventar. */
async function caducidad(host: string, token: string) {
  try {
    const d = await aMeta(
      `${host}/debug_token?input_token=${token}&access_token=${token}`);
    const cuando = d?.data?.expires_at;
    if (!cuando) return { caduca: null, dias: null };   // 0 = no caduca
    const dias = Math.round((cuando * 1000 - Date.now()) / 86400000);
    return { caduca: new Date(cuando * 1000).toISOString().slice(0, 10), dias };
  } catch {
    return { caduca: null, dias: null };
  }
}

/* ── Comprobar que el token sirve ──────────────────────────
   Antes de colgarle un botón a esto, hay que saber que la llave
   abre. Devuelve a qué cuenta apunta y cuánto le queda de cuota,
   sin enseñar el token jamás. */
async function comprobar() {
  const salida: any = { instagram: null, facebook: null };

  if (!TOKEN_IG) {
    salida.instagram = { ok: false, porque: 'No hay META_TOKEN_IG en el servidor.' };
  } else {
    try {
      const yo = await aMeta(
        `${IG}/me?fields=user_id,username,account_type,name&access_token=${TOKEN_IG}`);
      const idIG = yo.user_id || yo.id;
      let cuota = null;
      try {
        const c = await aMeta(
          `${IG}/${idIG}/content_publishing_limit?access_token=${TOKEN_IG}`);
        cuota = c?.data?.[0]?.quota_usage ?? null;
      } catch { /* la cuota es un extra: que no tumbe la comprobación */ }
      salida.instagram = {
        ok: true, id: idIG, usuario: yo.username,
        tipo: yo.account_type, nombre: yo.name, publicadasHoy: cuota,
        ...(await caducidad(IG, TOKEN_IG)),
      };
    } catch (e) {
      salida.instagram = { ok: false, porque: (e as Error).message };
    }
  }

  if (!TOKEN_FB) {
    salida.facebook = { ok: false, porque: 'No hay META_TOKEN_FB en el servidor.' };
  } else {
    try {
      // Nada de 'username': Meta lo descontinuo hace anos y pedirlo
      // tumba la consulta entera con un error que habla de v2.0.
      const pg = await aMeta(`${FB}/me?fields=id,name&access_token=${TOKEN_FB}`);
      salida.facebook = { ok: true, id: pg.id, usuario: pg.name,
                          nombre: pg.name, ...(await caducidad(FB, TOKEN_FB)) };
    } catch (e) {
      salida.facebook = { ok: false, porque: (e as Error).message };
    }
  }

  return salida;
}

/* ── Publicar de verdad ────────────────────────────────────

   TODO lo que decide si esto puede salir se lee de la BASE, no de
   lo que mande el navegador. El botón se puede esconder, pero la
   petición se puede fabricar a mano. Y publicar no se deshace:
   borrar un post no borra a quien ya lo vio. */

/* La misma huella que calcula el navegador, letra por letra. Si las
   dos no coinciden, una aprobación válida se vería como caducada —
   o peor, una caducada como válida. */
function selloDeRevision(p: any) {
  const archivos = Array.isArray(p.archivos) ? p.archivos
                 : p.archivo ? [{ ruta: p.archivo }] : [];
  /* El copy de Facebook se cuelga del de Instagram con un separador
     invisible en vez de ser un elemento aparte. Asi una pieza que no
     tenga copy propio de Facebook conserva EXACTAMENTE la huella que
     ya tenia, y las aprobaciones viejas no se caducan de golpe por un
     cambio de formato. */
  /* La portada de un reel se ve antes que el video: es arte, y se
     cuelga de la lista de archivos SOLO si existe, para que las
     piezas sin portada conserven la huella que ya tenian. */
  return JSON.stringify([
    [...archivos.map((a: any) => a.ruta),
     ...(p.portada?.ruta ? ['portada:' + p.portada.ruta] : [])],
    (p.copy || '') + (p.copy_fb ? '\u0000' + p.copy_fb : ''),
    p.titulo || '', p.fecha || '', (p.canales || []).join(','),
  ]);
}

/* El copy que le toca a cada red. Facebook hereda el de Instagram
   si no tiene uno propio: obligarte a escribir dos veces lo mismo
   solo lograria que el segundo se quedara viejo. */
function copyDe(p: any, red: 'ig' | 'fb') {
  return (red === 'fb' ? (p.copy_fb || p.copy) : p.copy) || '';
}

function archivosDe(p: any) {
  if (Array.isArray(p.archivos)) return p.archivos;
  if (p.archivo) return [{ ruta: p.archivo }];
  return [];
}

async function leerPieza(id: string) {
  const r = await fetch(
    `${URL_BASE}/rest/v1/registros?coleccion=eq.parrilla_piezas&id=eq.${encodeURIComponent(id)}&select=datos,borrado`,
    { headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN } });
  const filas = await r.json();
  if (!filas?.length || filas[0].borrado) throw new Error('Esa pieza ya no existe.');
  return filas[0].datos;
}

/* Meta descarga las imágenes por URL: no se le suben. La cubeta es
   privada, así que se firma un enlace temporal. Diez minutos es de
   sobra para que las baje, y poco para que sirva de algo si se
   filtrara. */
async function enlaceFirmado(ruta: string) {
  const limpia = ruta.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(`${URL_BASE}/storage/v1/object/sign/piezas/${limpia}`, {
    method: 'POST',
    headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN,
               'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: 600 }),
  });
  const d = await r.json().catch(() => null);
  if (!d?.signedURL) throw new Error('No pude firmar el enlace de ' + ruta.split('/').pop());
  return URL_BASE + '/storage/v1' + d.signedURL;
}

/* Instagram solo acepta JPEG. Se manda la versión de 1600 px y no el
   original: Instagram reescala a 1080 de todos modos, y un original
   de cámara puede pasarse del límite de peso y tumbar la publicación
   entera. Si el puntero de la versión de pantalla no corresponde a
   su ruta, se usa el original — más vale pesado que la foto
   equivocada. */
const TOPE_FOTO_META = 8 * 1024 * 1024;

/* CUANTAS LAMINAS ADMITE UN CARRUSEL

   Instagram-la-app subio de 10 a 20 en 2024. La Graph API --que es
   por donde publica esto-- documentaba 10 y las fuentes se
   contradicen sobre si ya se puso al dia.

   No se puede resolver leyendo: se sube a 20 y que conteste Meta.
   Si rechaza, su error trae el numero de verdad y este vuelve a 10
   con fundamento en vez de con una nota vieja. Falla seguro: la
   revision previa corre ANTES de mandar nada, asi que un rechazo no
   deja medio carrusel publicado.

   Este numero es el unico: la ficha lo lee de aqui para no volver a
   prometer 20 mientras la publicacion exige 10. */
const TOPE_LAMINAS_IG = 10;
/* Se probo con 20 y no se pudo concluir: la cuota de la API murio a
   media tanda, antes de que Meta llegara a opinar del numero. Lo que
   si es dato: Instagram WEB topa en 10, y veinte llamadas seguidas
   agotan la cuota aunque el limite las permitiera. Con eso, 20 es
   una apuesta y 10 es lo que se sabe que sale. */

/* El puntero de una variante tiene que corresponder a su ruta. Si
   no, se ensucio en algun lado y publicariamos la foto equivocada
   -- ya paso una vez con los sellos del carrusel. */
function varianteCoherente(a: any, prefijo: string) {
  const ruta = a.ruta || '';
  const guardado = a[prefijo];
  if (!guardado) return '';
  const barra = ruta.lastIndexOf('/');
  const base = ruta.slice(barra + 1).replace(/\.[^.]+$/, '');
  const debeSer = ruta.slice(0, barra + 1) + prefijo + '-' + base + '.jpg';
  return guardado === debeSer ? guardado : '';
}

/* QUE FOTO SE LE MANDA A META

   Meta recomprime todo lo que recibe, asi que lo unico que
   controlamos es cuantas compresiones van ANTES de la suya.

   1. La version de publicacion, si existe. Se genera a 1440 y al
      94% solo cuando el original no cabe en el limite de Meta.
   2. El ORIGINAL, cuando cabe. Una sola compresion, la de Meta.
      Es lo mejor posible.
   3. La de pantalla, para laminas viejas sin peso registrado. Es
      lo que se mandaba siempre hasta ahora: 1600 al 82%, hecha
      para MIRAR el post, no para publicarlo. Se conserva como
      ultimo recurso porque un original de camara puede pasarse
      del limite y tumbar la publicacion entera. */
function paraPublicar(a: any) {
  const alta = varianteCoherente(a, 'publicar');
  if (alta) return alta;
  if (typeof a.peso === 'number' && a.peso > 0 && a.peso <= TOPE_FOTO_META) {
    return a.ruta || '';
  }
  return varianteCoherente(a, 'previa') || a.ruta || '';
}

/* REVISAR EL ARTE ANTES DE MANDARLO

   Meta rechaza lo que no le sirve con errores que hablan de su API
   y no del problema: "Only photo or video can be accepted as media
   type" no le dice a nadie que subio un PNG. Mas vale negarse aqui
   y decir que pasa y como se arregla.

   Video todavia no: un Reel se sube por otro camino, con su propio
   tipo de contenedor y su propia espera. Negarlo claramente es
   mejor que intentarlo y fallar a medias. */
const VIDEOS = ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v'];

function extension(ruta: string) {
  const punto = ruta.lastIndexOf('.');
  return punto < 0 ? '' : ruta.slice(punto).toLowerCase();
}

function esVideo(a: any) {
  const t = String(a?.tipo || '');
  if (t) return t.startsWith('video/');
  return VIDEOS.includes(extension(a?.ruta || ''));
}

/* MEZCLAR VIDEO Y FOTOS

   Instagram SI admite carruseles mixtos, y el orden y la portada ya
   los decide el acomodo de las laminas -- que era la objecion por la
   que esto estaba prohibido, y dejo de valer cuando se pudo
   arrastrar para reacomodar.

   Facebook no: attached_media solo toma fotos, no hay forma de
   colgar un video de una publicacion de /feed. Ahi se niega y se
   dice que hacer, en vez de publicar el carrusel sin el video y
   dejar que alguien lo descubra despues.

   Un video SUELTO sigue yendo por su propio camino (Reel), que
   tiene otro contenedor y otra espera. */
function revisarArte(pieza: any, red: 'ig' | 'fb') {
  const archivos = archivosDe(pieza);
  const nombre = (a: any) => a.nombre || (a.ruta || '').split('/').pop();
  const videos = archivos.filter(esVideo);

  const mezcla = videos.length > 0 && videos.length !== archivos.length;

  /* Facebook no puede con el video, pero si con las fotos. En vez
     de negarse, publica el carrusel sin el video -- decision de
     Leo. Se avisa en la ficha ANTES y queda escrito en el registro
     DESPUES: lo que no se puede es que salga distinto en cada red
     y que nadie se entere.

     Lo unico que si se niega es quedarse sin nada que publicar. */
  if (mezcla && red === 'fb' && archivos.length - videos.length === 0) {
    throw new Error(
      'En Facebook este carrusel se queda sin nada: todas sus láminas son video.');
  }
  // Un video solo va como Reel; dos o mas sin fotos no es nada que
  // Instagram sepa publicar.
  if (!mezcla && videos.length > 1) {
    throw new Error(`Un solo video por pieza, y esta tiene ${videos.length}.`);
  }
  if (mezcla && archivos.length < 2) {
    throw new Error('Un carrusel necesita al menos dos láminas.');
  }

  // La portada de un reel va igual que una foto: JPEG.
  if (pieza.portada?.ruta) {
    const e = extension(pieza.portada.ruta);
    if (e !== '.jpg' && e !== '.jpeg') {
      throw new Error('La portada tiene que ser JPG. Vuelve a exportarla y súbela otra vez.');
    }
  }

  // Sólo las láminas de foto: en un carrusel mixto el video no
  // tiene por qué ser JPEG.
  if (red === 'ig') {
    // Instagram solo acepta JPEG. No es negociable ni convertible
    // desde aqui: el archivo se sube tal cual desde el navegador.
    const malos = archivos.filter((a: any) => !esVideo(a)).filter((a: any) => {
      const e = extension(paraPublicar(a));
      return e !== '.jpg' && e !== '.jpeg';
    });
    if (malos.length) {
      throw new Error(
        `Instagram solo acepta JPEG y «${nombre(malos[0])}» no lo es. ` +
        `Vuelve a exportarla como JPG y reemplázala en la pieza.`);
    }

    /* PROPORCION

       Meta acepta de 4:5 a 1.91:1 y nada mas. Una sola lamina fuera
       de rango y rechaza el carrusel ENTERO con el error 36003, que
       dice "The submitted image with aspect ratio X cannot be
       published" -- un numero, sin decir cual de las diez fue.

       Aqui se niega ANTES de mandar nada, nombrando el archivo. La
       ficha ya lo avisa al armar la pieza; esto es por si la pieza
       se armo con una version vieja de la pagina, o si alguien
       reemplazo una lamina por fuera.

       Solo se juzga lo que trae medidas: las laminas de antes de
       que esto existiera no las tienen, y negarse por no poder
       medir seria peor que el problema. */
    const fuera = archivos.filter((a: any) => !esVideo(a))
      .filter((a: any) => {
        if (!a.ancho || !a.alto) return false;
        const p = a.ancho / a.alto;
        return p < 0.79 || p > 1.92;
      });
    if (fuera.length) {
      const d = (a: any) => `«${nombre(a)}» ${a.ancho}×${a.alto} ` +
                            `(${(a.ancho / a.alto).toFixed(2)}:1)`;
      throw new Error(
        `Instagram acepta de 4:5 a 1.91:1 y ${fuera.length === 1
          ? 'esta lámina se sale' : 'estas láminas se salen'}: ` +
        `${fuera.map(d).join(', ')}. ` +
        `Con una basta para que rebote el carrusel completo. ` +
        `Recórtalas a 1080×1350, 1080×1080 o 1080×566.`);
    }
  }
}

async function aMetaPost(url: string, campos: Record<string, string>) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(campos),
  });
  const texto = await r.text();
  let d: any = null;
  try { d = texto ? JSON.parse(texto) : null; } catch { d = texto; }
  if (!r.ok || d?.error) {
    const e = d?.error || {};
    throw new Error([e.error_user_title, e.error_user_msg || e.message]
      .filter(Boolean).join(': ') || `Meta respondió ${r.status}`);
  }
  return d;
}

/* Un contenedor recién creado puede tardar en estar listo. Para
   fotos suele ser inmediato; para VIDEO no -- Instagram lo transcodi-
   fica y eso tarda minutos. Meta recomienda preguntar una vez por
   minuto durante cinco. Se pregunta mas seguido pero durante el
   mismo rato: si el video ya quedó, no tiene sentido esperar un
   minuto entero para enterarse. */
async function esperarContenedor(id: string, video = false) {
  const cada = video ? 5000 : 1500;
  const veces = video ? 60 : 8;          // 5 minutos / 12 segundos
  const que = video ? 'el video' : 'la imagen';

  for (let i = 0; i < veces; i++) {
    const d = await aMeta(`${IG}/${id}?fields=status_code,status&access_token=${TOKEN_IG}`);
    if (d.status_code === 'FINISHED') return;
    if (d.status_code === 'ERROR' || d.status_code === 'EXPIRED') {
      // 'status' trae el motivo de verdad; 'status_code' solo dice ERROR.
      throw new Error(`Instagram rechazó ${que}: ${d.status || d.status_code}`);
    }
    await new Promise((r) => setTimeout(r, cada));
  }
  throw new Error(`Instagram tardó demasiado en preparar ${que}.`);
}

async function publicarEnInstagram(pieza: any) {
  if (!TOKEN_IG) throw new Error('No hay llave de Instagram en el servidor.');

  const archivos = archivosDe(pieza);
  if (!archivos.length) throw new Error('La pieza no tiene arte que publicar.');
  if (archivos.length > TOPE_LAMINAS_IG) {
    throw new Error(
      `Instagram admite ${TOPE_LAMINAS_IG} láminas y esta tiene ${archivos.length}.`);
  }
  revisarArte(pieza, 'ig');

  const yo = await aMeta(`${IG}/me?fields=user_id&access_token=${TOKEN_IG}`);
  const idIG = yo.user_id || yo.id;
  const copy = copyDe(pieza, 'ig');
  let contenedor: string;
  const video = esVideo(archivos[0]);

  if (video) {
    /* En Instagram todo video es Reel: el formato de video suelto ya
       no existe. share_to_feed lo deja tambien en el perfil, que es
       lo que espera cualquiera que lo suba desde el telefono. */
    const d = await aMetaPost(`${IG}/${idIG}/media`, {
      media_type: 'REELS',
      video_url: await enlaceFirmado(archivos[0].ruta),
      share_to_feed: 'true',
      caption: copy,
      access_token: TOKEN_IG,
      /* PORTADA. Si la ficha trae una imagen, Instagram la pone de
         portada del reel (en el perfil y en la pestaña de Reels). Sin
         ella, toma un cuadro del video por su cuenta. */
      ...(pieza.portada?.ruta
        ? { cover_url: await enlaceFirmado(pieza.portada.ruta) } : {}),
    });
    contenedor = d.id;
    await esperarContenedor(contenedor, true);
  } else if (archivos.length === 1) {
    const d = await aMetaPost(`${IG}/${idIG}/media`, {
      image_url: await enlaceFirmado(paraPublicar(archivos[0])),
      caption: copy,
      access_token: TOKEN_IG,
    });
    contenedor = d.id;
    await esperarContenedor(contenedor);
  } else {
    /* Cada lámina primero, y después el carrusel que las junta.

       Una lámina puede ser video: Instagram acepta carruseles
       mixtos. Antes iban TODAS por image_url, así que meter un mp4
       tumbaba la publicación entera -- y no en el momento de
       subirlo, sino el día que tocaba salir. */
    const hijos: string[] = [];
    for (const a of archivos) {
      const video = esVideo(a);
      const d = await aMetaPost(`${IG}/${idIG}/media`, {
        ...(video
          ? { media_type: 'VIDEO', video_url: await enlaceFirmado(a.ruta) }
          : { image_url: await enlaceFirmado(paraPublicar(a)) }),
        is_carousel_item: 'true',
        access_token: TOKEN_IG,
      });
      // El video tarda mucho más en quedar listo que una imagen.
      await esperarContenedor(d.id, video);
      hijos.push(d.id);
    }
    const d = await aMetaPost(`${IG}/${idIG}/media`, {
      media_type: 'CAROUSEL',
      children: hijos.join(','),
      caption: copy,
      access_token: TOKEN_IG,
    });
    contenedor = d.id;
    await esperarContenedor(contenedor);
  }

  const salida = await aMetaPost(`${IG}/${idIG}/media_publish`, {
    creation_id: contenedor,
    access_token: TOKEN_IG,
  });

  let enlace = null;
  try {
    const m = await aMeta(`${IG}/${salida.id}?fields=permalink&access_token=${TOKEN_IG}`);
    enlace = m.permalink || null;
  } catch { /* el permalink es un extra: ya se publicó */ }

  return { id: salida.id, enlace, laminas: archivos.length, video };
}

/* La portada de un video de Facebook se sube como archivo: el punto
   de /thumbnails no la baja de un enlace como hace Instagram. */
async function portadaFacebook(idVideo: string, ruta: string) {
  const img = await fetch(await enlaceFirmado(ruta));
  if (!img.ok) throw new Error('no pude leer la portada de la cubeta');
  const forma = new FormData();
  forma.append('source', new Blob([await img.arrayBuffer()], { type: 'image/jpeg' }), 'portada.jpg');
  forma.append('is_preferred', 'true');
  forma.append('access_token', TOKEN_FB);
  const r = await fetch(`${FB}/${idVideo}/thumbnails`, { method: 'POST', body: forma });
  const d = await r.json().catch(() => null);
  if (!r.ok || d?.error) throw new Error(d?.error?.message || `Meta respondió ${r.status}`);
}

/* Facebook no tiene carrusel como Instagram. Varias fotos se suben
   sin publicar y despues se juntan en un solo post: asi salen como
   una publicacion con galeria y no como cinco posts sueltos. */
async function publicarEnFacebook(pieza: any) {
  if (!TOKEN_FB) throw new Error('No hay llave de Facebook en el servidor.');

  const archivos = archivosDe(pieza);
  revisarArte(pieza, 'fb');
  const pagina = await aMeta(`${FB}/me?fields=id,name&access_token=${TOKEN_FB}`);
  const copy = copyDe(pieza, 'fb');
  let idPost: string;
  let aviso = '';

  if (archivos.length === 1 && esVideo(archivos[0])) {
    /* El video de pagina va por su propio punto de entrada, y el
       texto se llama 'description' y no 'message'. */
    const d = await aMetaPost(`${FB}/${pagina.id}/videos`, {
      file_url: await enlaceFirmado(archivos[0].ruta),
      description: copy,
      access_token: TOKEN_FB });
    idPost = d.post_id || d.id;
    /* PORTADA. /videos no acepta la imagen por enlace: se baja de la
       cubeta y se le sube al video ya creado como miniatura
       preferida. El video YA salio, asi que si esto falla no se
       tumba nada: se anota y se cambia a mano en Facebook. */
    if (pieza.portada?.ruta && d.id) {
      try { await portadaFacebook(d.id, pieza.portada.ruta); }
      catch (e) { aviso = `Salió sin la portada (${(e as Error).message}); cámbiala a mano en Facebook.`; }
    }
  } else if (!archivos.length) {
    const d = await aMetaPost(`${FB}/${pagina.id}/feed`, {
      message: copy, access_token: TOKEN_FB });
    idPost = d.id;
  } else {
    /* UNA FOTO O DIEZ, EL MISMO CAMINO

       Publicar por /photos deja la foto en el album de la pagina y
       Facebook genera una historia de "foto anadida" -- aparece en
       Fotos y no como publicacion del muro. Se ve distinto de lo que
       cualquiera espera al programar un post.

       El camino bueno es subirlas SIN publicar y colgarlas de una
       publicacion de /feed. Eso da un post normal, con su texto y su
       foto. 'temporary' evita ademas que se amontonen en el album.

       Esto valia para varias fotos desde el principio; la de una
       sola era la que estaba mal. */
    /* Sin los videos: Facebook no los puede colgar de una
       publicacion de /feed. El aviso de que salio sin ellos va en
       el registro, mas abajo. */
    const soloFotos = archivos.filter((a: any) => !esVideo(a));
    const fotos: string[] = [];
    for (const a of soloFotos) {
      const d = await aMetaPost(`${FB}/${pagina.id}/photos`, {
        url: await enlaceFirmado(paraPublicar(a)),
        published: 'false', temporary: 'true', access_token: TOKEN_FB });
      fotos.push(d.id);
    }
    const campos: Record<string, string> = { message: copy, access_token: TOKEN_FB };
    fotos.forEach((id, i) => {
      campos[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id });
    });
    const d = await aMetaPost(`${FB}/${pagina.id}/feed`, campos);
    idPost = d.id;
  }

  let enlace = null;
  try {
    const m = await aMeta(`${FB}/${idPost}?fields=permalink_url&access_token=${TOKEN_FB}`);
    enlace = m.permalink_url || null;
    // Los reels regresan el enlace sin dominio ("/reel/123/"): en la ficha no abre.
    if (enlace && enlace.startsWith('/')) enlace = 'https://www.facebook.com' + enlace;
  } catch { /* el enlace es un extra: ya se publico */ }

  /* Si se quedaron videos fuera, se dice AQUI, en el registro que
     ve el equipo -- no solo en la ficha antes de publicar. Que
     Facebook e Instagram salgan distintos es una decision tomada,
     no un accidente que haya que reconstruir despues. */
  const dejados = archivos.filter((a: any) => esVideo(a)).length;
  return {
    id: idPost, enlace, laminas: archivos.length - dejados,
    ...(dejados ? { sinVideo: dejados } : {}),
    ...(aviso ? { aviso } : {}),
  };
}

/* ── El candado ────────────────────────────────────────────

   7-dic-2026: el reel del Día D salió DOS VECES. Leo le dio
   «Publicar ahora», Meta tardó casi cuatro minutos con el video, y
   mientras tanto pasó el reloj, vio la pieza sin publicar y la mandó
   otra vez. Además, cada camino guardaba al final la ficha COMPLETA
   tal como la leyó al empezar, y el último en terminar borró lo que
   había escrito el otro.

   Ahora: antes de hablar con Meta la pieza se APARTA en la base
   (atómico, ver supabase/candado_publicar.sql). Si ya está apartada,
   nadie más la toca. Al terminar se escribe SOLO lo que cambió, encima
   de lo que haya en la base en ese momento. */
async function rpc(nombre: string, args: any) {
  const r = await fetch(`${URL_BASE}/rest/v1/rpc/${nombre}`, {
    method: 'POST',
    headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN,
               'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const texto = await r.text();
  if (!r.ok) throw new Error(`La base no respondió (${nombre}): ${texto.slice(0, 200)}`);
  return texto ? JSON.parse(texto) : null;
}

/* Devuelve { estado: 'apartada', datos } con la ficha FRESCA, o
   'ocupada' (alguien la publica ahora mismo), o 'colgada' (alguien
   empezó hace más de 10 minutos y no terminó: no se sabe si salió). */
function apartar(id: string, quien: string, tomarColgada = false) {
  return rpc('apartar_publicacion', { p_id: id, p_quien: quien, p_tomar_colgada: tomarColgada });
}

/* Cierra lo apartado. Escribe por red lo que salió, el estado y el
   error si hubo, y quita el apartado (salvo soltar=false). */
async function cerrar(id: string, opciones: {
  salidas?: Record<string, any>, quien?: string,
  error?: any, limpiarError?: boolean, soltar?: boolean,
} = {}) {
  const cuando = new Date().toISOString();
  const publicaciones: Record<string, any> = {};
  for (const [red, r] of Object.entries<any>(opciones.salidas || {})) {
    publicaciones[red] = { id: r.id, enlace: r.enlace, cuando, por: opciones.quien || '',
                           ...(r.aviso ? { aviso: r.aviso } : {}) };
  }
  const poner: Record<string, any> = {};
  if (Object.keys(publicaciones).length) {
    poner.estado = 'publicado';
    poner.publicado = cuando;
    poner.actualizado = cuando;
  }
  if (opciones.error) poner.autoerror = opciones.error;
  await rpc('cerrar_publicacion', {
    p_id: id, p_publicaciones: publicaciones, p_poner: poner,
    p_quitar: !opciones.error && opciones.limpiarError ? ['autoerror'] : [],
    p_soltar: opciones.soltar !== false,
  });
}

function horaDe(iso: string) {
  try {
    return new Date(iso).toLocaleTimeString('es-MX',
      { timeZone: 'America/Tijuana', hour: 'numeric', minute: '2-digit' });
  } catch { return ''; }
}


/* ── Formatos que NO van al muro ───────────────────────────

   Este archivo decide que publicar por el tipo y la cantidad de
   archivos; el campo 'formato' de la ficha nunca lo ha leido. Para
   Carrusel o Foto da igual --se deduce igual de bien-- pero para
   Story no: una historia lleva arte vertical 1080x1920, y mandarla
   por aqui la cuelga en la cuadricula atravesada. Sin deshacer.

   La Pizarra no publica historias; se suben a mano desde el
   telefono. Entonces lo correcto no es adivinar: es negarse y
   decir por que. */
const FORMATOS_A_MANO: Record<string, string> = {
  Story: 'Las historias se suben a mano desde el teléfono: La Pizarra '
       + 'todavía no las publica. Si la mandara, saldría como post en el '
       + 'muro, con el arte vertical atravesado en la cuadrícula.',
};

function soloAMano(p: any): string {
  return FORMATOS_A_MANO[String((p && p.formato) || '').trim()] || '';
}

/* ── Lo que ya está en las redes ───────────────────────────

   Hasta aqui la Pizarra solo hablaba con Meta para publicar. Lo que
   se subia a mano (un Reel desde el telefono, un post desde Business
   Suite) no dejaba rastro, y la parrilla se quedaba sin saber que
   habia salido. Esto LEE las ultimas publicaciones de cada red y dice
   cuales ya tienen ficha y cuales no. Solo lee: no publica, no borra,
   no cambia nada en Meta. */
async function fichasPublicadas() {
  const r = await fetch(
    `${URL_BASE}/rest/v1/registros?coleccion=eq.parrilla_piezas&borrado=is.false&select=id,datos`,
    { headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN } });
  const filas = await r.json();
  const mapa: Record<string, { id: string; titulo: string }> = {};
  for (const f of (filas || [])) {
    const p = f.datos || {};
    for (const [red, pub] of Object.entries(p.publicaciones || {}) as [string, any][]) {
      const ficha = { id: f.id, titulo: p.titulo || '' };
      if (pub?.id) mapa[`${red}:${pub.id}`] = ficha;
      // Facebook guarda a veces el id del video y a veces el del post;
      // el enlace desempata.
      if (pub?.enlace) mapa[`${red}:${pub.enlace}`] = ficha;
    }
  }
  return mapa;
}

function tipoIG(m: any) {
  if (m.media_product_type === 'REELS') return 'Reel';
  if (m.media_product_type === 'STORY') return 'Story';
  if (m.media_type === 'CAROUSEL_ALBUM') return 'Carrusel';
  if (m.media_type === 'VIDEO') return 'Video';
  return 'Foto';
}

function tipoFB(p: any) {
  const t = String(p.attachments?.data?.[0]?.media_type || p.attachments?.data?.[0]?.type || '');
  if (/video|reel/i.test(t)) return 'Video';
  if (/album/i.test(t)) return 'Carrusel';
  if (/photo/i.test(t)) return 'Foto';
  return 'Post';
}

async function recientes() {
  const fichas = await fichasPublicadas();
  const ficha = (red: string, id: string, enlace: string) =>
    fichas[`${red}:${id}`] || (enlace ? fichas[`${red}:${enlace}`] : undefined) || null;
  const salida: any = { instagram: [], facebook: [], errores: {} };

  if (TOKEN_IG) {
    try {
      const yo = await aMeta(`${IG}/me?fields=user_id&access_token=${TOKEN_IG}`);
      const idIG = yo.user_id || yo.id;
      const d = await aMeta(`${IG}/${idIG}/media?fields=id,caption,media_type,` +
        `media_product_type,permalink,timestamp,thumbnail_url,media_url&limit=20&access_token=${TOKEN_IG}`);
      salida.instagram = (d.data || []).map((m: any) => ({
        red: 'ig', id: m.id, tipo: tipoIG(m), cuando: m.timestamp, copy: m.caption || '',
        enlace: m.permalink || '', miniatura: m.thumbnail_url || m.media_url || '',
        ficha: ficha('ig', m.id, m.permalink || ''),
      }));
    } catch (e) { salida.errores.ig = (e as Error).message; }
  } else salida.errores.ig = 'No hay llave de Instagram en el servidor.';

  if (TOKEN_FB) {
    try {
      const pg = await aMeta(`${FB}/me?fields=id&access_token=${TOKEN_FB}`);
      const d = await aMeta(`${FB}/${pg.id}/posts?fields=id,message,created_time,` +
        `permalink_url,full_picture,attachments{media_type,type}&limit=20&access_token=${TOKEN_FB}`);
      salida.facebook = (d.data || []).map((p: any) => ({
        red: 'fb', id: p.id, tipo: tipoFB(p), cuando: p.created_time, copy: p.message || '',
        enlace: p.permalink_url || '', miniatura: p.full_picture || '',
        ficha: ficha('fb', p.id, p.permalink_url || ''),
      }));
    } catch (e) { salida.errores.fb = (e as Error).message; }
  } else salida.errores.fb = 'No hay llave de Facebook en el servidor.';

  return salida;
}

/* La portada de una publicacion, guardada en la cubeta para que la
   ficha tenga algo que mostrar. Los enlaces de imagen de Meta caducan
   en horas: guardar el enlace seria guardar una ficha que se queda en
   blanco manana. La URL se vuelve a pedir a Meta por el id -- nunca se
   descarga lo que mande el navegador. */
async function guardarPortada(red: string, medio: string, idPieza: string) {
  if (!/^[a-z0-9]{6,30}$/.test(idPieza)) throw new Error('Pieza no válida.');
  if (!/^[0-9_]{5,60}$/.test(medio)) throw new Error('Publicación no válida.');
  let url = '';
  if (red === 'ig') {
    const m = await aMeta(`${IG}/${medio}?fields=thumbnail_url,media_url&access_token=${TOKEN_IG}`);
    url = m.thumbnail_url || m.media_url || '';
  } else if (red === 'fb') {
    const p = await aMeta(`${FB}/${medio}?fields=full_picture&access_token=${TOKEN_FB}`);
    url = p.full_picture || '';
  } else throw new Error('Red no válida.');
  if (!url) throw new Error('Esa publicación no trae imagen de portada.');

  const img = await fetch(url);
  if (!img.ok) throw new Error('Meta no entregó la portada.');
  const tipo = img.headers.get('content-type') || 'image/jpeg';
  if (!tipo.startsWith('image/')) throw new Error('La portada no es una imagen.');
  const bytes = new Uint8Array(await img.arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) throw new Error('La portada pesa demasiado.');

  const ruta = `${idPieza}/portada-${red}-${medio}.jpg`;
  const s = await fetch(`${URL_BASE}/storage/v1/object/piezas/${ruta}`, {
    method: 'POST',
    headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN,
               'Content-Type': tipo, 'x-upsert': 'true' },
    body: bytes,
  });
  if (!s.ok) throw new Error('No pude guardar la portada.');
  return { ruta, peso: bytes.length, tipo };
}

/* ── La tanda automatica ───────────────────────────────────

   La llama el reloj de la base cada pocos minutos. Publica UNA por
   corrida: si el sistema estuvo caido y hay cinco atrasadas salen
   todas, pero separadas, en vez de vaciarse de golpe en el muro.

   Las condiciones son las mismas que las del boton, ni una menos.
   Que no haya nadie mirando no es razon para relajarlas -- es razon
   para lo contrario. */
async function tanda() {
  const r = await fetch(
    `${URL_BASE}/rest/v1/registros?coleccion=eq.parrilla_piezas&borrado=is.false&select=id,datos`,
    { headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN } });
  const filas = await r.json();
  const ahora = ahoraEnTijuana();

  const listas = (filas || [])
    .filter((f: any) => {
      const p = f.datos || {};
      if (!p.autopublicar) return false;
      if (soloAMano(p)) return false;      // ver FORMATOS_A_MANO
      const ap = p.aprobacion || {};
      if (ap.estado !== 'aprobado') return false;
      if (ap.sello && ap.sello !== selloDeRevision(p)) return false;
      if (!archivosDe(p).length) return false;
      const posibles = ['ig', 'fb'].filter((c) => (p.canales || []).includes(c));
      const faltan = posibles.filter((c) => !(p.publicaciones || {})[c]);
      if (!faltan.length) return false;
      const momento = leMomento(p);
      return !!momento && momento <= ahora;
    })
    .sort((a: any, b: any) =>
      (leMomento(a.datos) || '').localeCompare(leMomento(b.datos) || ''));

  /* LAS QUE SE QUEDAN FUERA POR EL FORMATO NO SE CALLAN.

     Saltarlas y ya seria el fallo silencioso de siempre: llega su
     hora, no sale nada, y nadie se entera hasta que alguien
     pregunta por el post. Se anota UNA vez --si ya dice lo mismo no
     se vuelve a escribir-- porque el reloj corre cada pocos minutos
     y machacar el registro seria peor que no avisar. */
  for (const f of (filas || [])) {
    const p = f.datos || {};
    const porque = soloAMano(p);
    if (!porque || !p.autopublicar) continue;
    const momento = leMomento(p);
    if (!momento || momento > ahora) continue;
    const posibles = ['ig', 'fb'].filter((c) => (p.canales || []).includes(c));
    if (!posibles.filter((c) => !(p.publicaciones || {})[c]).length) continue;
    if ((p.autoerror || {}).texto === porque) continue;
    p.autoerror = { cuando: new Date().toISOString(), texto: porque };
    await fetch(
      `${URL_BASE}/rest/v1/registros?coleccion=eq.parrilla_piezas&id=eq.${encodeURIComponent(f.id)}`, {
        method: 'PATCH',
        headers: { apikey: LLAVE_ADMIN, Authorization: 'Bearer ' + LLAVE_ADMIN,
                   'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ datos: p, actualizado: new Date().toISOString() }),
      });
  }

  if (!listas.length) return { revisadas: filas?.length || 0, publicada: null, ahora };

  /* La mas atrasada primero. Si esa la esta publicando alguien en
     este momento, se pasa a la siguiente: el reloj no espera ni
     empuja, y la otra publicacion termina sola. */
  for (const { id } of listas) {
    const toma = await apartar(id, 'La Pizarra (automático)');

    if (toma?.estado === 'colgada') {
      /* Alguien empezo a publicarla hace mas de 10 minutos y no
         termino: la funcion murio a medias. Pudo haber salido o no, y
         el reloj NO lo adivina -- adivinar mal es otro post repetido.
         Se avisa una vez y se deja para una persona. */
      const p = toma.datos || {};
      const texto = `Se empezó a publicar a las ${horaDe(toma.publicando?.desde)}` +
        `${toma.publicando?.por ? ' (' + toma.publicando.por + ')' : ''} y no terminó. ` +
        'Revisa en Instagram y Facebook si salió: si salió, márcala con «Ya lo publiqué»; ' +
        'si no, dale «Publicar ahora».';
      if ((p.autoerror || {}).texto !== texto) {
        await cerrar(id, { error: { cuando: new Date().toISOString(), texto }, soltar: false });
      }
      continue;
    }
    if (toma?.estado !== 'apartada') continue;   // ocupada o ya no existe

    /* Con la ficha FRESCA, no con la que se leyo al principio: entre
       una y otra pudo haber salido por el boton. */
    const pieza = toma.datos;
    const posibles = ['ig', 'fb'].filter((c) => (pieza.canales || []).includes(c));
    const pedidas = posibles.filter((c) => !(pieza.publicaciones || {})[c]);
    if (!pedidas.length || (pieza.aprobacion || {}).estado !== 'aprobado') {
      await cerrar(id);
      continue;
    }

    const salidas: Record<string, any> = {};
    const fallos: Record<string, string> = {};
    try {
      for (const red of pedidas) {
        try {
          salidas[red] = red === 'ig'
            ? await publicarEnInstagram(pieza)
            : await publicarEnFacebook(pieza);
        } catch (e) {
          fallos[red] = (e as Error).message;
        }
      }
    } finally {
      /* Que salio sola queda anotado: si alguien ve el post y no
         recuerda haberlo mandado, la respuesta tiene que estar aqui.
         Y un fallo silencioso es lo peor que puede pasarle a esto: se
         guarda para que aparezca en los avisos. */
      await cerrar(id, {
        salidas, quien: 'La Pizarra (automático)', limpiarError: true,
        error: Object.keys(fallos).length ? {
          cuando: new Date().toISOString(),
          texto: Object.entries(fallos).map(([r, m]) => `${r}: ${m}`).join(' · '),
        } : null,
      });
    }

    return { ahora, publicada: pieza.titulo, salidas: Object.keys(salidas), fallos };
  }

  return { revisadas: filas?.length || 0, publicada: null, ahora };
}


Deno.serve(async (peticion) => {
  if (peticion.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    /* El reloj entra por otra puerta: no tiene sesion de nadie. Se
       comprueba antes que nada y con comparacion de longitud fija
       para no filtrar el secreto por el tiempo de respuesta. */
    if (peticion.headers.get('x-pizarra-reloj')) {
      const dado = peticion.headers.get('x-pizarra-reloj') || '';
      const ok = SECRETO_RELOJ.length > 0 && dado.length === SECRETO_RELOJ.length &&
        dado.split('').reduce((a, c, i) => a | (c.charCodeAt(0) ^ SECRETO_RELOJ.charCodeAt(i)), 0) === 0;
      if (!ok) return responder({ error: 'Reloj no reconocido.' }, 403);
      /* Con la misma llave se puede LEER lo publicado sin sesion de
         nadie: asi se coteja desde la terminal (supabase/recientes.py)
         sin abrir el navegador. Solo leer; publicar sigue siendo cosa
         de la tanda y de las personas. */
      const c = await peticion.json().catch(() => ({}));
      if (c.accion === 'recientes') return responder(await recientes());
      return responder(await tanda());
    }

    const quien = await quienLlama(peticion);
    const cuerpo = await peticion.json().catch(() => ({}));
    const accion = cuerpo.accion || '';
    const idPieza = cuerpo.pieza || '';

    if (accion === 'comprobar') {
      // Comprobar no publica nada, pero enseña a qué cuentas está
      // atada la herramienta. Eso no es para cualquiera.
      if (quien.rol !== 'admin' && quien.rol !== 'direccion') {
        return responder({ error: 'Tu rol no puede revisar la conexión.' }, 403);
      }
      return responder(await comprobar());
    }

    /* Leer lo publicado y traer la portada para una ficha: lo mismo
       que puede quien publica o revisa. No cambia nada en Meta. */
    if (accion === 'recientes' || accion === 'portada') {
      if (!['admin', 'direccion', 'publicacion'].includes(quien.rol)) {
        return responder({ error: 'Tu rol no puede ver lo publicado en las redes.' }, 403);
      }
      if (accion === 'recientes') return responder(await recientes());
      return responder(await guardarPortada(String(cuerpo.red || ''),
        String(cuerpo.medio || ''), String(cuerpo.pieza || '')));
    }

    if (accion === 'publicar') {
      if (quien.rol !== 'admin' && quien.rol !== 'publicacion') {
        return responder({ error: 'Tu rol no publica en las redes.' }, 403);
      }

      const pieza = await leerPieza(idPieza);

      /* Mismo guardia que la tanda: el boton no es una excepcion.
         Va ANTES que la aprobacion porque no depende de ella -- una
         historia no se publica por aqui ni aprobada ni sin aprobar.
         Ver FORMATOS_A_MANO, arriba. */
      const aMano = soloAMano(pieza);
      if (aMano) return responder({ error: aMano }, 400);

      const ap = pieza.aprobacion || {};
      if (ap.estado !== 'aprobado') {
        return responder({ error: 'Solo se publica lo aprobado. Falta el visto bueno.' }, 400);
      }
      if (ap.sello && ap.sello !== selloDeRevision(pieza)) {
        return responder({ error: 'La pieza cambió después de aprobarse. Hay que revisarla otra vez.' }, 400);
      }
      /* A donde diga la pieza. Instagram y Facebook se publican por
         separado a proposito: el crossposting de Meta refleja el
         post tal cual, con el mismo recorte y el mismo copy, y lo
         que funciona en una red no funciona igual en la otra.

         PUBLICADO ES POR RED, NO DE LA PIEZA ENTERA. Una pieza que
         ya salio en Facebook puede salir despues en Instagram: son
         dos decisiones distintas y el sistema no tiene por que
         darla por terminada solo porque una de las dos ocurrio. */
      const canales = pieza.canales || [];
      const posibles = ['ig', 'fb'].filter((c) => canales.includes(c));
      if (!posibles.length) {
        return responder({ error: 'Esta pieza no tiene Instagram ni Facebook entre sus canales.' }, 400);
      }

      /* EL CANDADO, TAMBIEN PARA EL BOTON

         Se aparta la pieza antes de hablar con Meta. Si el reloj (o
         otra pestaña, u otro clic) ya la esta publicando, se dice y no
         se manda otra vez. Una persona SI puede tomar una publicacion
         colgada (empezo hace mas de 10 minutos y no termino): ella
         puede revisar las redes; el reloj no. */
      const toma = await apartar(idPieza, quien.nombre, true);
      if (toma?.estado === 'ocupada') {
        const por = toma.publicando?.por ? ` (${toma.publicando.por})` : '';
        return responder({ error: `Ya se está publicando desde las ${horaDe(toma.publicando?.desde)}${por}. ` +
          'Con video tarda unos minutos: espera a que termine y vuelve a abrir la ficha. No le des otra vez.' }, 409);
      }
      if (toma?.estado !== 'apartada') {
        return responder({ error: 'No encontré la pieza.' }, 404);
      }

      let cerrada = false;
      try {
        /* Con la ficha FRESCA: entre que se abrio la vista previa y
           este clic pudo haber salido por el reloj. */
        const fresca = toma.datos;
        const yaSalieron = posibles.filter((c) => (fresca.publicaciones || {})[c]);
        const faltan = posibles.filter((c) => !yaSalieron.includes(c));
        let pedidas = Array.isArray(cuerpo.redes) && cuerpo.redes.length
          ? posibles.filter((c) => cuerpo.redes.includes(c))
          : (faltan.length ? faltan : posibles);

        if (!pedidas.length) {
          return responder({ error: 'Esas redes no están entre los canales de la pieza.' }, 400);
        }

        /* Volver a publicar a proposito se puede (se borro el post y
           se rehace), pero solo si quien dio el clic VIO el aviso de
           que ya habia salido: el navegador lo dice con «repetir». Sin
           eso, las redes donde ya salio se quitan. Un navegador viejo
           que no conoce «repetir» queda del lado seguro. */
        const omitidas = cuerpo.repetir ? [] : pedidas.filter((c) => yaSalieron.includes(c));
        pedidas = pedidas.filter((c) => !omitidas.includes(c));
        if (!pedidas.length) {
          const nombres = omitidas.map((c) => c === 'ig' ? 'Instagram' : 'Facebook').join(' y ');
          return responder({ error: `Ya salió en ${nombres}. No se mandó otra vez.` }, 409);
        }

        /* Si una red falla, la que ya salio NO se pierde: se registra
           lo que si ocurrio y se dice claramente que falto. Deshacer
           una publicacion no es posible, asi que fingir que no paso
           seria peor que el fallo. */
        const salidas: Record<string, any> = {};
        const fallos: Record<string, string> = {};

        try {
          for (const red of pedidas) {
            try {
              salidas[red] = red === 'ig'
                ? await publicarEnInstagram(fresca)
                : await publicarEnFacebook(fresca);
            } catch (e) {
              fallos[red] = (e as Error).message;
            }
          }
        } finally {
          /* EL FALLO SE GUARDA AUNQUE SEA A MANO: los dos caminos
             escriben en el mismo sitio, para que una publicacion que
             no sale deje rastro. Y lo que salio se anota aunque algo
             mas truene. */
          await cerrar(idPieza, {
            salidas, quien: quien.nombre, limpiarError: true,
            error: Object.keys(fallos).length ? {
              cuando: new Date().toISOString(),
              quien: quien.nombre,
              texto: Object.entries(fallos).map(([r, m]) => `${r}: ${m}`).join(' · '),
            } : null,
          });
          cerrada = true;
        }

        if (!Object.keys(salidas).length) {
          return responder({ error: Object.values(fallos).join(' · ') }, 400);
        }
        return responder({ ok: true, salidas, fallos, omitidas });
      } finally {
        if (!cerrada) await cerrar(idPieza).catch(() => {});
      }
    }

    return responder({ error: 'Acción desconocida: ' + accion }, 400);
  } catch (e) {
    return responder({ error: (e as Error).message }, 400);
  }
});
