-- migrate:up
create table app.harness_dim (harness text primary key);
insert into app.harness_dim values ('claude-code'), ('cursor'), ('cursor-agent'), ('kiro');

create table app.model_dim (
  harness text not null,
  model_id text not null,
  family text,
  primary key (harness, model_id)
);

revoke all on app.harness_dim, app.model_dim from fwcoach_app;
grant select, insert on app.harness_dim, app.model_dim to fwcoach_rollup;

-- migrate:down
drop table app.model_dim, app.harness_dim;
