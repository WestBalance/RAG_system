

2. How do I exit the Python interpreter using a function?
9. When are default argument values evaluated?

База: overlap 1200/200, topK=5, reranker включён, порог 0.35, полный prompt, precise. В каждой строке указано отклонение от базы.

| Вариант         | Изменение                   | Precision@K | Recall@K	| MRR   | Hit Rate  | Условная оценка, 0–2  | Условное время, с |
| baseline        | База                        | 0.100       | 0.500		| 0.250 | 0.500     | 1.000					| 48.500 |
| fixed-1200      | Без overlap, размер 1200    | 0.100       | 0.500		| 0.167 | 0.500		| 0.500					| 43.000 |
| overlap-800-100 | Размер 800, overlap 100     | 0.400       | 1.000		| 0.750 | 1.000		| 2.000					| 55.000 |
| top3            | K=3                         | 0.167       | 0.500		| 0.250 | 0.500		| 1.000					| 39.000 |
| top8            | K=8                         | 0.188       | 1.000		| 0.333 | 1.000		| 1.500					| 76.000 |
| no-reranker     | Reranker выключен           | 0.100       | 0.500		| 0.167 | 0.500		| 1.000					| 47.500 |
| threshold-050   | Порог 0.50                  | 0.100       | 0.500		| 0.500 | 0.500		| 1.000					| 37.500 |
| prompt-concise  | Короткий prompt             | 
