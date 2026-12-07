-- ═══════════════════════════════════════════════════════════
--  CANDADO PARA PUBLICAR · 7-dic-2026
--
--  Lo que pasó: el reel del Día D salió DOS VECES en Instagram y
--  en Facebook. Leo le dio «Publicar ahora» a las 12:36; Meta tardó
--  casi cuatro minutos en procesar el video, y mientras tanto la
--  ficha seguía sin decir «publicada». A las 12:40 pasó el reloj
--  automático, vio una pieza aprobada, con la hora vencida y sin
--  publicar, y la mandó otra vez. Nada impedía que dos publicaciones
--  de la misma pieza corrieran al mismo tiempo.
--
--  Además, al terminar, cada camino guardaba la ficha COMPLETA como
--  la había leído al empezar: la segunda en terminar borró lo que
--  había escrito la primera (y un cambio de notas hecho a mano en
--  medio).
--
--  Esto pone tres cosas:
--
--  1. apartar_publicacion(): antes de hablar con Meta, la pieza se
--     aparta con datos.publicando = {desde, por}. Es atómico (FOR
--     UPDATE): si dos llegan juntos, uno espera y luego ve el
--     apartado. Un apartado de menos de 10 minutos = «ocupada».
--     Más viejo = «colgada» (la función murió a medias): el reloj NO
--     la toma, porque no sabe si salió o no; una persona sí puede.
--
--  2. cerrar_publicacion(): al terminar se escribe SÓLO lo que cambió
--     (publicaciones por red, estado, error) encima de lo que haya en
--     la base en ese momento, y se quita el apartado.
--
--  3. cuidar_publicaciones (disparador): una pestaña vieja que guarde
--     la ficha no puede borrar el registro de lo que ya salió ni el
--     apartado. Si lo borrara, el reloj volvería a publicar.
--
--  Correr con:  python supabase/correr.py supabase/candado_publicar.sql
-- ═══════════════════════════════════════════════════════════

create or replace function public.apartar_publicacion(
  p_id text, p_quien text, p_tomar_colgada boolean default false)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d jsonb;
  desde timestamptz;
begin
  select datos into d from registros
   where coleccion = 'parrilla_piezas' and id = p_id and not borrado
   for update;
  if d is null then
    return jsonb_build_object('estado', 'no_existe');
  end if;

  if jsonb_typeof(d -> 'publicando') = 'object' then
    desde := (d -> 'publicando' ->> 'desde')::timestamptz;
    if desde > now() - interval '10 minutes' then
      return jsonb_build_object('estado', 'ocupada', 'publicando', d -> 'publicando');
    end if;
    if not p_tomar_colgada then
      return jsonb_build_object('estado', 'colgada', 'publicando', d -> 'publicando',
                                'datos', d);
    end if;
  end if;

  update registros
     set datos = datos || jsonb_build_object('publicando',
                   jsonb_build_object('desde', now(), 'por', p_quien)),
         actualizado = now()
   where coleccion = 'parrilla_piezas' and id = p_id
  returning datos into d;

  return jsonb_build_object('estado', 'apartada', 'datos', d);
end $$;


create or replace function public.cerrar_publicacion(
  p_id text,
  p_publicaciones jsonb default '{}'::jsonb,
  p_poner jsonb default '{}'::jsonb,
  p_quitar text[] default '{}'::text[],
  p_soltar boolean default true)
returns void
language plpgsql security definer set search_path = public as $$
begin
  -- Le avisa al disparador que esta vez SÍ se quita el apartado.
  perform set_config('pizarra.cerrando', case when p_soltar then '1' else '' end, true);

  update registros
     set datos = (case when p_soltar then datos - 'publicando' else datos end
                  - coalesce(p_quitar, '{}'::text[]))
                 || coalesce(p_poner, '{}'::jsonb)
                 || case when coalesce(p_publicaciones, '{}'::jsonb) = '{}'::jsonb
                         then '{}'::jsonb
                         else jsonb_build_object('publicaciones',
                                case when jsonb_typeof(datos -> 'publicaciones') = 'object'
                                     then datos -> 'publicaciones' else '{}'::jsonb end
                                || p_publicaciones)
                    end,
         actualizado = now()
   where coleccion = 'parrilla_piezas' and id = p_id;

  perform set_config('pizarra.cerrando', '', true);
end $$;


create or replace function public.cuidar_publicaciones()
returns trigger
language plpgsql as $$
begin
  if new.coleccion <> 'parrilla_piezas' then
    return new;
  end if;

  -- Lo que ya salió no se olvida: se juntan las redes viejas con las
  -- nuevas (si la nueva trae una red, gana la nueva).
  if jsonb_typeof(old.datos -> 'publicaciones') = 'object' then
    new.datos := new.datos || jsonb_build_object('publicaciones',
      (old.datos -> 'publicaciones')
      || case when jsonb_typeof(new.datos -> 'publicaciones') = 'object'
              then new.datos -> 'publicaciones' else '{}'::jsonb end);
    if (old.datos ? 'publicado') and not (new.datos ? 'publicado') then
      new.datos := new.datos || jsonb_build_object('publicado', old.datos -> 'publicado');
    end if;
  end if;

  -- El apartado sólo lo quita cerrar_publicacion().
  if jsonb_typeof(old.datos -> 'publicando') = 'object'
     and not (new.datos ? 'publicando')
     and coalesce(current_setting('pizarra.cerrando', true), '') <> '1' then
    new.datos := new.datos || jsonb_build_object('publicando', old.datos -> 'publicando');
  end if;

  return new;
end $$;

create or replace trigger cuidar_publicaciones
  before update on public.registros
  for each row execute function public.cuidar_publicaciones();


-- Sólo el servidor (la función «publicar», con la llave de dueño)
-- aparta y cierra. Nadie desde el navegador.
revoke all on function public.apartar_publicacion(text, text, boolean) from public, anon, authenticated;
revoke all on function public.cerrar_publicacion(text, jsonb, jsonb, text[], boolean) from public, anon, authenticated;
grant execute on function public.apartar_publicacion(text, text, boolean) to service_role;
grant execute on function public.cerrar_publicacion(text, jsonb, jsonb, text[], boolean) to service_role;
