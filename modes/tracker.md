# Modo: tracker — Tracker de Aplicaciones

Lee y muestra `data/applications.md`.

**Formato del tracker:**
```markdown
| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
```

Estados canónicos (fuente: `templates/states.yml`): `Evaluated` → `Applied` → `Responded` → `Interview` → `Offer` / `Rejected` / `Discarded` / `SKIP`

- `Applied` = el candidato envió su candidatura
- `Responded` = la empresa ha respondido (aún sin entrevista)
- Outreach proactivo (LinkedIn power move): no es un estado, anotarlo en la columna Notes

Si el usuario pide actualizar un estado, editar la fila correspondiente.

Mostrar también estadísticas:
- Total de aplicaciones
- Por estado
- Score promedio
- % con PDF generado
- % con report generado
