module.exports = ({ lines }) => {
  const costCentres = new Map();

  lines.forEach(({ centre, income, expense }) => {
    const totalIncome = BigInt(income) || BigInt(0);
    const totalExpense = BigInt(expense) || BigInt(0);

    if (centre === null) {
      centre = 'UNASSIGNED';
    }

    if (!costCentres.has(centre)) {
      costCentres.set(centre, { income: totalIncome, expense: totalExpense, surplus: totalIncome - totalExpense });
    } else {
      const existing = costCentres.get(centre);
      costCentres.set(centre, {
        income: existing.income + totalIncome,
        expense: existing.expense + totalExpense,
        surplus: existing.surplus + (totalIncome - totalExpense)
      });
    }
  });

  const rows = Array.from(costCentres.entries()).map(([centre, { income, expense, surplus }]) => {
    return { centre, income: income.toString(), expense: expense.toString(), surplus: surplus.toString() };
  });

  rows.sort((a, b) => a.centre.localeCompare(b.centre));

  const totals = {
    income: costCentres.values().reduce((acc, { income }) => acc + income, BigInt(0)).toString(),
    expense: costCentres.values().reduce((acc, { expense }) => acc + expense, BigInt(0)).toString(),
    surplus: costCentres.values().reduce((acc, { surplus }) => acc + surplus, BigInt(0)).toString()
  };

  return { rows, totals };
};
